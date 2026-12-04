// US-305: modifier groups (Milk: oat / almond; Extras: extra shot…), their
// options and price adjustments, and the products they are attached to.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { audit, badRequest, conflict, notFound, str, tx, uuid } from '../http.js';

const router = Router();
const manage = requirePermission('products.manage');

/** SQL: the modifier groups of product `alias`, in the shape applyModifiers() expects. */
export const modifierGroupsSql = (alias) => `(
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', g.id, 'name', g.name, 'required', g.required, 'multiple', g.multiple,
           'options', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'price_cents', m.price_cents)
                                                 ORDER BY m.sort_order, m.name), '[]')
                         FROM modifiers m WHERE m.group_id = g.id AND m.active))
         ORDER BY g.sort_order, g.name), '[]')
    FROM product_modifier_groups pg JOIN modifier_groups g ON g.id = pg.group_id
   WHERE pg.product_id = ${alias}.id)`;

function parse(b) {
  const f = {
    name: str(b?.name, { field: 'Name', required: true, max: 60 }),
    required: Boolean(b?.required),
    multiple: Boolean(b?.multiple),
  };
  const options = Array.isArray(b?.options) ? b.options : [];
  if (!options.length) throw badRequest('Add at least one option');
  if (options.length > 50) throw badRequest('A group can have at most 50 options');
  f.options = options.map((o, i) => {
    const n = o.price === '' || o.price == null ? 0 : Number(o.price);
    if (!Number.isFinite(n) || Math.abs(n) > 100000) throw badRequest('Option prices must be amounts like 3.00 or -1.00');
    return { id: o.id ? uuid(o.id, 'option id') : null, name: str(o.name, { field: 'Option name', required: true, max: 60 }),
      price_cents: Math.round(n * 100), sort_order: i };
  });
  const names = f.options.map((o) => o.name.toLowerCase());
  if (new Set(names).size !== names.length) throw badRequest('Two options have the same name');
  f.product_ids = [...new Set((Array.isArray(b?.product_ids) ? b.product_ids : []).map((id) => uuid(id, 'product_id')))];
  return f;
}

async function save(client, req, id, f) {
  if ((await client.query('SELECT 1 FROM modifier_groups WHERE lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2)',
    [f.name, id])).rowCount) throw conflict('There is already a modifier group with that name');
  if (id) {
    const r = await client.query('UPDATE modifier_groups SET name = $1, required = $2, multiple = $3 WHERE id = $4',
      [f.name, f.required, f.multiple, id]);
    if (!r.rowCount) throw notFound('Modifier group not found');
  } else {
    id = (await client.query(
      `INSERT INTO modifier_groups (tenant_id, name, required, multiple, sort_order)
       VALUES (current_tenant_id(), $1, $2, $3, (SELECT coalesce(max(sort_order), 0) + 1 FROM modifier_groups)) RETURNING id`,
      [f.name, f.required, f.multiple])).rows[0].id;
  }
  // Options: keep the ones sent back (by id), add new ones, remove the rest.
  const keep = f.options.filter((o) => o.id).map((o) => o.id);
  await client.query('DELETE FROM modifiers WHERE group_id = $1 AND NOT (id = ANY($2::uuid[]))', [id, keep]);
  for (const o of f.options) {
    if (o.id) {
      const r = await client.query('UPDATE modifiers SET name = $1, price_cents = $2, sort_order = $3 WHERE id = $4 AND group_id = $5',
        [o.name, o.price_cents, o.sort_order, o.id, id]);
      if (!r.rowCount) throw badRequest('An option belongs to another group');
    } else {
      await client.query(`INSERT INTO modifiers (tenant_id, group_id, name, price_cents, sort_order)
                          VALUES (current_tenant_id(), $1, $2, $3, $4)`, [id, o.name, o.price_cents, o.sort_order]);
    }
  }
  await client.query('DELETE FROM product_modifier_groups WHERE group_id = $1', [id]);
  const attached = (await client.query(
    `INSERT INTO product_modifier_groups (tenant_id, product_id, group_id)
     SELECT current_tenant_id(), p.id, $1 FROM products p WHERE p.id = ANY($2::uuid[])`, [id, f.product_ids])).rowCount;
  if (attached !== f.product_ids.length) throw badRequest('A product in the list no longer exists');
  await audit(client, req, req.method === 'POST' ? 'modifier_group.created' : 'modifier_group.updated', 'modifier_group', id, {
    name: f.name, required: f.required, multiple: f.multiple,
    options: f.options.map((o) => `${o.name} ${o.price_cents}`), products: f.product_ids.length });
  return id;
}

const GROUPS = `
  SELECT g.*,
         (SELECT coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'price_cents', m.price_cents) ORDER BY m.sort_order), '[]')
            FROM modifiers m WHERE m.group_id = g.id) AS options,
         (SELECT coalesce(array_agg(pg.product_id), '{}') FROM product_modifier_groups pg WHERE pg.group_id = g.id) AS product_ids
    FROM modifier_groups g`;

router.get('/', async (req, res) => {
  res.json(await tx(req, async (c) => (await c.query(`${GROUPS} ORDER BY g.sort_order, g.name`)).rows));
});

router.post('/', manage, async (req, res) => {
  const f = parse(req.body);
  const row = await tx(req, async (c) => {
    const id = await save(c, req, null, f);
    return (await c.query(`${GROUPS} WHERE g.id = $1`, [id])).rows[0];
  });
  res.status(201).json(row);
});

router.put('/:id', manage, async (req, res) => {
  const id = uuid(req.params.id);
  const f = parse(req.body);
  const row = await tx(req, async (c) => {
    await save(c, req, id, f);
    return (await c.query(`${GROUPS} WHERE g.id = $1`, [id])).rows[0];
  });
  res.json(row);
});

router.delete('/:id', manage, async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = (await c.query('DELETE FROM modifier_groups WHERE id = $1 RETURNING name', [id])).rows[0];
    if (!r) throw notFound('Modifier group not found');
    await audit(c, req, 'modifier_group.deleted', 'modifier_group', id, { name: r.name });
  });
  res.status(204).end();
});

export default router;
