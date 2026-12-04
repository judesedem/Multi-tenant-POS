// US-1305: in-app help centre. Anyone signed in can search and read; the
// articles are platform content managed from the platform console.
import { Router } from 'express';
import { adminPool } from '../db.js';
import { badRequest, notFound } from '../http.js';

const router = Router();
const LIST = 'slug, title, summary, contexts, updated_at';

/** ?q= searches (whole words and word starts); ?context= lists a screen's articles. */
router.get('/', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  const context = String(req.query.context || '').trim().slice(0, 40);
  if (q) {
    const words = q.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    if (!words.length) return res.json([]);
    // Each word may be the start of a longer one: "refu" finds "refund".
    const tsq = words.map((w) => `${w}:*`).join(' & ');
    const rows = (await adminPool.query(
      `SELECT ${LIST}, ts_rank(search, to_tsquery('english', $1)) AS rank,
              ts_headline('english', body, to_tsquery('english', $1), 'MaxWords=24, MinWords=10, StartSel=**, StopSel=**') AS snippet
         FROM help_articles
        WHERE published AND (search @@ to_tsquery('english', $1) OR title ILIKE $2)
        ORDER BY ($3 = ANY(contexts)) DESC, rank DESC, title LIMIT 20`, [tsq, `%${q}%`, context])).rows;
    return res.json(rows);
  }
  if (context) {
    return res.json((await adminPool.query(`SELECT ${LIST} FROM help_articles WHERE published AND $1 = ANY(contexts) ORDER BY title`, [context])).rows);
  }
  res.json((await adminPool.query(`SELECT ${LIST} FROM help_articles WHERE published ORDER BY title`)).rows);
});

router.get('/:slug', async (req, res) => {
  const a = (await adminPool.query(
    `UPDATE help_articles SET views = views + 1 WHERE slug = $1 AND published
     RETURNING slug, title, summary, body, contexts, updated_at`, [String(req.params.slug)])).rows[0];
  if (!a) throw notFound('Help article not found');
  a.related = (await adminPool.query(
    `SELECT slug, title FROM help_articles WHERE published AND slug <> $1 AND contexts && $2 ORDER BY title LIMIT 4`, [a.slug, a.contexts])).rows;
  res.json(a);
});

router.post('/:slug/feedback', async (req, res) => {
  if (typeof req.body?.helpful !== 'boolean') throw badRequest('Say whether it helped');
  const r = await adminPool.query(
    `UPDATE help_articles SET helpful_yes = helpful_yes + $2::int, helpful_no = helpful_no + (1 - $2::int) WHERE slug = $1 AND published`,
    [String(req.params.slug), req.body.helpful ? 1 : 0]);
  if (!r.rowCount) throw notFound('Help article not found');
  res.status(204).end();
});

export default router;
