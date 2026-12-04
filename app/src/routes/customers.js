// EP-07: customers (US-701), purchase history (US-702), points (US-703),
// marketing consent (US-704).
import { Router } from 'express';
import { HttpError, audit, badRequest, conflict, forbidden, int, notFound, str, tx, uuid } from '../http.js';
import { requirePermission } from '../auth.js';

const router = Router();
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const has = (req, p) => req.auth.permissions.includes(p);
// Cashiers find and add customers at the till; the full record is for customers.manage.
function requireTillOrManager(req, _res, next) {
  if (has(req, 'pos.sell') || has(req, 'customers.manage')) return next();
  next(forbidden());
}

export const digits = (phone) => String(phone || '').replace(/\D/g, '');

function fields(b) {
  const f = {
    name: str(b?.name, { field: 'Name', required: true, max: 120 }),
    phone: str(b?.phone, { field: 'Phone', max: 40 }),
    email: str(b?.email, { field: 'Email', max: 200 }).toLowerCase(),
    notes: str(b?.notes, { field: 'Notes', max: 500 }),
  };
  if (f.email && !EMAIL.test(f.email)) throw badRequest('That email address does not look right');
  if (f.phone && digits(f.phone).length < 6) throw badRequest('That phone number is too short');
  if (!f.phone && !f.email) throw badRequest('Add a phone number or an email address');
  return { ...f, phone_digits: digits(f.phone) };
}

// US-306: putting a customer on a price list (their customer group).
async function priceListField(client, b) {
  if (!b?.price_list_id) return null;
  const id = uuid(b.price_list_id, 'price_list_id');
  if (!(await client.query('SELECT 1 FROM price_lists WHERE id = $1', [id])).rowCount) throw badRequest('That price list does not exist');
  return id;
}

/** Customers who share the phone (last 9 digits, so country codes match) or email. */
async function findDuplicates(client, f, exceptId = null) {
  return (await client.query(
    `SELECT id, name, phone, email FROM customers
      WHERE ($3::uuid IS NULL OR id <> $3) AND anonymised_at IS NULL
        AND (($1 <> '' AND right(phone_digits, 9) = right($1, 9)) OR ($2 <> '' AND email = $2))
      LIMIT 5`, [f.phone_digits, f.email, exceptId])).rows;
}

async function recordConsent(client, req, customerId, consented, source) {
  await client.query(
    `UPDATE customers SET marketing_consent = $2, consent_updated_at = now(), updated_at = now() WHERE id = $1`,
    [customerId, consented]);
  await client.query(
    `INSERT INTO customer_consent_events (tenant_id, customer_id, consented, source, member_id)
     VALUES (current_tenant_id(), $1, $2, $3, $4)`, [customerId, consented, source, req.auth.memberId]);
}

// ---------------------------------------------------------------- search & create (US-701)

const LIST = `SELECT c.id, c.name, c.phone, c.email, c.points_balance, c.marketing_consent, c.created_at, c.price_list_id,
                     (SELECT name FROM price_lists pl WHERE pl.id = c.price_list_id) AS price_list_name,
                     (SELECT max(s.sold_at) FROM sales s WHERE s.customer_id = c.id) AS last_visit
                FROM customers c`;

router.get('/', requireTillOrManager, async (req, res) => {
  const q = String(req.query.q || '').trim();
  const qDigits = digits(q);
  const rows = await tx(req, async (c) => (await c.query(
    `${LIST}
      WHERE c.anonymised_at IS NULL AND ($1 = ''
         OR lower(c.name) LIKE '%' || lower($1) || '%'
         OR c.email LIKE '%' || lower($1) || '%'
         OR (length($2) >= 3 AND c.phone_digits LIKE '%' || $2 || '%'))
      ORDER BY ${q ? 'lower(c.name)' : 'c.created_at DESC'} LIMIT ${has(req, 'customers.manage') && !q ? 200 : 20}`,
    [q, qDigits])).rows);
  res.json(rows);
});

router.post('/', requireTillOrManager, async (req, res) => {
  const f = fields(req.body);
  const consent = Boolean(req.body?.marketing_consent);
  const out = await tx(req, async (client) => {
    // Warn about a likely duplicate first; the till can still go ahead.
    if (!req.body?.force) {
      const dupes = await findDuplicates(client, f);
      if (dupes.length) {
        throw new HttpError(409, 'A customer with that phone or email already exists', { duplicates: dupes });
      }
    }
    const row = (await client.query(
      `INSERT INTO customers (tenant_id, name, phone, phone_digits, email, notes, created_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6) RETURNING id, name, phone, email, points_balance, marketing_consent`,
      [f.name, f.phone, f.phone_digits, f.email, f.notes, req.auth.memberId])).rows[0];
    const source = req.body?.source === 'back_office' ? 'back_office' : 'till';
    if (consent) await recordConsent(client, req, row.id, true, source);
    await audit(client, req, 'customer.created', 'customer', row.id, { name: f.name, consent });
    return { ...row, marketing_consent: consent };
  });
  res.status(201).json(out);
});

// ---------------------------------------------------------------- profile & history (US-702)

router.get('/:id', requirePermission('customers.manage'), async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, async (c) => {
    const customer = (await c.query(
      'SELECT cu.*, pl.name AS price_list_name FROM customers cu LEFT JOIN price_lists pl ON pl.id = cu.price_list_id WHERE cu.id = $1',
      [id])).rows[0];
    if (!customer) throw notFound('Customer not found');
    const stats = (await c.query(
      `SELECT count(*) FILTER (WHERE kind = 'sale')::int AS visits,
              coalesce(sum(total_cents), 0)::int AS net_spent_cents,
              coalesce(round(avg(total_cents) FILTER (WHERE kind = 'sale')), 0)::int AS avg_basket_cents,
              min(sold_at) AS first_visit, max(sold_at) AS last_visit
         FROM sales WHERE customer_id = $1`, [id])).rows[0];
    const sales = (await c.query(
      `SELECT s.id, s.kind, s.receipt_no, s.total_cents, s.sold_at, s.points_earned, s.points_redeemed,
              st.name AS store_name, (SELECT count(*)::int FROM sale_lines l WHERE l.sale_id = s.id) AS lines
         FROM sales s JOIN stores st ON st.id = s.store_id
        WHERE s.customer_id = $1 ORDER BY s.sold_at DESC LIMIT 50`, [id])).rows;
    const top = (await c.query(
      `SELECT l.name, sum(l.qty)::int AS qty FROM sale_lines l JOIN sales s ON s.id = l.sale_id
        WHERE s.customer_id = $1 GROUP BY l.name HAVING sum(l.qty) > 0 ORDER BY qty DESC LIMIT 5`, [id])).rows;
    const points = (await c.query(
      `SELECT g.change, g.balance_after, g.reason, g.note, g.created_at, s.receipt_no
         FROM loyalty_ledger g LEFT JOIN sales s ON s.id = g.sale_id
        WHERE g.customer_id = $1 ORDER BY g.id DESC LIMIT 50`, [id])).rows;
    const consent = (await c.query(
      `SELECT e.consented, e.source, e.created_at, u.full_name AS recorded_by
         FROM customer_consent_events e LEFT JOIN memberships m ON m.id = e.member_id LEFT JOIN users u ON u.id = m.user_id
        WHERE e.customer_id = $1 ORDER BY e.id DESC`, [id])).rows;
    return { ...customer, stats, sales, top_products: top, points, consent_history: consent };
  }));
});

router.put('/:id', requirePermission('customers.manage'), async (req, res) => {
  const id = uuid(req.params.id);
  const f = fields(req.body);
  const out = await tx(req, async (client) => {
    f.price_list_id = await priceListField(client, req.body);
    const before = (await client.query('SELECT * FROM customers WHERE id = $1', [id])).rows[0];
    if (!before) throw notFound('Customer not found');
    if (before.anonymised_at) throw conflict('This customer\'s details were erased at their request');
    if (!req.body?.force) {
      const dupes = await findDuplicates(client, f, id);
      if (dupes.length) throw new HttpError(409, 'Another customer has that phone or email', { duplicates: dupes });
    }
    const row = (await client.query(
      `UPDATE customers SET name = $1, phone = $2, phone_digits = $3, email = $4, notes = $5, price_list_id = $7, updated_at = now()
        WHERE id = $6 RETURNING *`, [f.name, f.phone, f.phone_digits, f.email, f.notes, id, f.price_list_id])).rows[0];
    const changed = Object.fromEntries(['name', 'phone', 'email', 'notes', 'price_list_id']
      .filter((k) => before[k] !== f[k]).map((k) => [k, { from: before[k], to: f[k] }]));
    await audit(client, req, 'customer.updated', 'customer', id, changed);
    return row;
  });
  res.json(out);
});

// ---------------------------------------------------------------- consent (US-704)

// Giving consent at the till is allowed; anyone serving the customer can also
// record a withdrawal, which must never be harder than giving it.
router.post('/:id/consent', requireTillOrManager, async (req, res) => {
  const id = uuid(req.params.id);
  const consented = Boolean(req.body?.consented);
  const source = ['till', 'back_office', 'customer_request'].includes(req.body?.source) ? req.body.source : 'back_office';
  const out = await tx(req, async (client) => {
    const c = (await client.query('SELECT marketing_consent, anonymised_at FROM customers WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!c) throw notFound('Customer not found');
    if (c.anonymised_at) throw conflict('This customer\'s details were erased at their request');
    if (c.marketing_consent === consented) return { marketing_consent: consented, changed: false };
    await recordConsent(client, req, id, consented, source);
    await audit(client, req, consented ? 'customer.consent_given' : 'customer.consent_withdrawn', 'customer', id, { source });
    return { marketing_consent: consented, changed: true };
  });
  res.json(out);
});

// ---------------------------------------------------------------- points correction (US-703)

router.post('/:id/points', requirePermission('settings.manage'), async (req, res) => {
  const id = uuid(req.params.id);
  const change = int(req.body?.change, { field: 'Points', min: -1_000_000, max: 1_000_000 });
  if (!change) throw badRequest('Enter a number of points to add or remove');
  const note = str(req.body?.note, { field: 'Reason', required: true, max: 200 });
  const out = await tx(req, async (client) => {
    const c = (await client.query('SELECT points_balance, anonymised_at FROM customers WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!c) throw notFound('Customer not found');
    if (c.anonymised_at) throw conflict('This customer\'s details were erased at their request');
    if (c.points_balance + change < 0) throw conflict(`The customer only has ${c.points_balance} points`);
    const balance = await movePoints(client, { customerId: id, change, reason: 'adjust', note, memberId: req.auth.memberId });
    await audit(client, req, 'customer.points_adjusted', 'customer', id, { change, note, balance });
    return { points_balance: balance };
  });
  res.json(out);
});

/** Adds a ledger row and updates the balance in one step; returns the new balance. */
export async function movePoints(client, { customerId, change, reason, saleId = null, note = '', memberId = null }) {
  const { points_balance: balance } = (await client.query(
    'UPDATE customers SET points_balance = points_balance + $2, updated_at = now() WHERE id = $1 RETURNING points_balance',
    [customerId, change])).rows[0];
  await client.query(
    `INSERT INTO loyalty_ledger (tenant_id, customer_id, sale_id, change, balance_after, reason, note, member_id)
     VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7)`, [customerId, saleId, change, balance, reason, note, memberId]);
  return balance;
}

// Marketing list (US-704): only customers who currently consent, so a
// withdrawal is honoured by anything sent from this list.
router.get('/export/marketing.csv', requirePermission('customers.manage'), async (req, res) => {
  const rows = await tx(req, async (c) => (await c.query(
    `SELECT name, phone, email, consent_updated_at FROM customers WHERE marketing_consent ORDER BY lower(name)`)).rows);
  await tx(req, (c) => audit(c, req, 'customer.marketing_list_exported', 'customer', '', { rows: rows.length }));
  const cell = (v) => {
    const s = v instanceof Date ? v.toISOString() : String(v ?? '');
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  res.type('text/csv').attachment('marketing-consenting-customers.csv')
    .send([['name', 'phone', 'email', 'consented_at'], ...rows.map((r) => [r.name, r.phone, r.email, r.consent_updated_at])]
      .map((r) => r.map(cell).join(',')).join('\n'));
});

export default router;
