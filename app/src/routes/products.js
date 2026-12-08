import { containsPan } from '../pci.js';
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { audit, badRequest, conflict, int, notFound, str, tx, uuid } from '../http.js';
import { moveStock } from '../inventory.js';
import { modifierGroupsSql } from './modifiers.js';

const router = Router();
// US-1402: the catalog is head office's. Staff limited to some stores change
// prices and the menu for their stores through store overrides instead.
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.auth?.storeIds) {
    return res.status(403).json({ error: 'The catalog is managed by head office. Use Store catalog to change prices or the menu in your store.' });
  }
  next();
});

const SELECT = `
  SELECT p.*, c.name AS category_name, c.color AS category_color,
         t.name AS tax_name, t.rate AS tax_rate, t.inclusive AS tax_inclusive
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN tax_rates t ON t.id = p.tax_rate_id`;

// Catalog for the till and the back office. The till caches this for offline use.
// With ?store_id the rows carry stock_qty, the quantity on hand in that store.
// list_prices (US-306) maps each price list that includes the product to its price there.
router.get('/', async (req, res) => {
  const includeInactive = req.query.all === '1';
  const q = req.query.q ? `%${String(req.query.q).toLowerCase()}%` : null;
  const storeId = req.query.store_id ? uuid(req.query.store_id, 'store_id') : null;
  const till = req.query.till === '1';
  const rows = await tx(req, async (c) => (await c.query(
    `SELECT x.*, CASE WHEN x.track_stock THEN coalesce(sl.qty, 0) END AS stock_qty,
            so.price_cents AS store_price_cents, coalesce(so.available, true) AS available_here,
            (SELECT coalesce(jsonb_object_agg(i.price_list_id, i.price_cents), '{}')
               FROM price_list_items i WHERE i.product_id = x.id) AS list_prices,
            ${modifierGroupsSql('x')} AS modifier_groups,
            -- US-301: what this store's tax rules charge instead.
            st.name AS store_tax_name, st.rate AS store_tax_rate, st.inclusive AS store_tax_inclusive
       FROM (${SELECT}
     WHERE ($1 OR p.active)
       AND ($2::text IS NULL OR lower(p.name) LIKE $2 OR lower(p.sku) LIKE $2 OR p.barcode LIKE $2)) x
       LEFT JOIN stock_levels sl ON sl.product_id = x.id AND sl.store_id = $3
       LEFT JOIN store_product_overrides so ON so.product_id = x.id AND so.store_id = $3
       LEFT JOIN store_tax_rules sr ON sr.tax_rate_id = x.tax_rate_id AND sr.store_id = $3
       LEFT JOIN tax_rates st ON st.id = sr.applied_tax_rate_id
     WHERE NOT ($4 AND so.available IS FALSE)
     ORDER BY (SELECT sort_order FROM categories WHERE id = x.category_id) NULLS LAST, x.name, x.variant_name`,
    [includeInactive, q, storeId, till])).rows);
  for (const r of rows) {
    if (r.store_tax_rate != null) Object.assign(r, { tax_name: r.store_tax_name, tax_rate: r.store_tax_rate, tax_inclusive: r.store_tax_inclusive });
    delete r.store_tax_name; delete r.store_tax_rate; delete r.store_tax_inclusive;
  }
  res.json(rows);
});

function parseMoney(value, field) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw badRequest(`${field} must be a positive amount`);
  return Math.round(n * 100);
}

async function validate(client, body) {
  const p = {
    name: str(body.name, { field: 'Name', required: true, max: 120 }),
    variant_name: str(body.variant_name, { field: 'Variant', max: 60 }),
    sku: str(body.sku, { field: 'SKU', required: true, max: 60 }),
    barcode: str(body.barcode, { field: 'Barcode', max: 60 }) || null,
    price_cents: parseMoney(body.price, 'Price'),
    cost_cents: body.cost === '' || body.cost == null ? 0 : parseMoney(body.cost, 'Cost'),
    category_id: body.category_id ? uuid(body.category_id, 'category_id') : null,
    tax_rate_id: body.tax_rate_id ? uuid(body.tax_rate_id, 'tax_rate_id') : null,
    parent_id: body.parent_id ? uuid(body.parent_id, 'parent_id') : null,
    active: body.active === undefined ? true : Boolean(body.active),
    track_stock: body.track_stock === undefined ? true : Boolean(body.track_stock),
    reorder_point: body.reorder_point === '' || body.reorder_point == null ? null
      : int(body.reorder_point, { field: 'Reorder point', min: 0, max: 1_000_000 }),
    reorder_qty: body.reorder_qty === '' || body.reorder_qty == null ? null
      : int(body.reorder_qty, { field: 'Reorder quantity', min: 1, max: 1_000_000 }),
  };
  if (!p.tax_rate_id) {
    p.tax_rate_id = (await client.query('SELECT id FROM tax_rates WHERE is_default LIMIT 1')).rows[0]?.id || null;
  }
  return p;
}

function uniqueViolation(err) {
  if (err.code === '23505') {
    throw conflict(err.constraint?.includes('barcode') ? 'Another product already uses that barcode' : 'Another product already uses that SKU');
  }
  throw err;
}

router.post('/', requirePermission('products.manage'), async (req, res) => {
  const row = await tx(req, async (client) => {
    const p = await validate(client, req.body || {});
    const r = (await client.query(
      `INSERT INTO products (tenant_id, name, variant_name, sku, barcode, price_cents, cost_cents, category_id, tax_rate_id,
                             parent_id, active, track_stock, reorder_point, reorder_qty)
       VALUES (current_tenant_id(), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [p.name, p.variant_name, p.sku, p.barcode, p.price_cents, p.cost_cents, p.category_id, p.tax_rate_id, p.parent_id, p.active,
        p.track_stock, p.reorder_point, p.reorder_qty],
    ).catch(uniqueViolation)).rows[0];
    await audit(client, req, 'product.created', 'product', r.id, { sku: p.sku, price_cents: p.price_cents });
    // Optional opening stock, counted into one store.
    const opening = req.body?.opening_stock;
    if (p.track_stock && opening !== undefined && opening !== '' && opening !== null) {
      const qty = int(opening, { field: 'Opening stock', min: 0, max: 1_000_000 });
      const storeId = req.body.store_id ? uuid(req.body.store_id, 'store_id')
        : (await client.query('SELECT id FROM stores WHERE active ORDER BY created_at LIMIT 1')).rows[0]?.id;
      if (!(await client.query('SELECT 1 FROM stores WHERE id = $1', [storeId])).rowCount) throw badRequest('Store not found');
      if (qty > 0) await moveStock(client, { storeId, product: r, change: qty, reason: 'opening', memberId: req.auth.memberId });
    }
    return { id: r.id };
  });
  res.status(201).json(row);
});

router.put('/:id', requirePermission('products.manage'), async (req, res) => {
  const id = uuid(req.params.id);
  const row = await tx(req, async (client) => {
    const before = (await client.query('SELECT * FROM products WHERE id = $1', [id])).rows[0];
    if (!before) throw notFound('Product not found');
    const p = await validate(client, req.body || {});
    await client.query(
      `UPDATE products SET name=$1, variant_name=$2, sku=$3, barcode=$4, price_cents=$5, cost_cents=$6,
              category_id=$7, tax_rate_id=$8, parent_id=$9, active=$10, track_stock=$12, reorder_point=$13, reorder_qty=$14,
              updated_at=now() WHERE id=$11`,
      [p.name, p.variant_name, p.sku, p.barcode, p.price_cents, p.cost_cents, p.category_id, p.tax_rate_id, p.parent_id, p.active, id,
        p.track_stock, p.reorder_point, p.reorder_qty],
    ).catch(uniqueViolation);
    const changed = {};
    for (const k of ['name', 'variant_name', 'sku', 'barcode', 'price_cents', 'cost_cents', 'active', 'track_stock',
      'reorder_point', 'reorder_qty']) {
      if (before[k] !== p[k]) changed[k] = { from: before[k], to: p[k] };
    }
    // Price changes are called out separately so they are easy to find (US-1201).
    await audit(client, req, changed.price_cents ? 'product.price_changed' : 'product.updated', 'product', id, changed);
    return { id };
  });
  res.json(row);
});

/**
 * US-304: CSV import. Columns: name, sku, price, [cost, barcode, category,
 * variant, stock, reorder_point]. stock is the count on hand in the first store. Rows update the product with the same SKU, otherwise create one.
 * With dry_run the response reports per-row errors without saving anything.
 */
router.post('/import', requirePermission('products.manage'), async (req, res) => {
  const csv = String(req.body?.csv || '');
  const dryRun = Boolean(req.body?.dry_run);
  const rows = parseCsv(csv);
  if (rows.length < 2) throw badRequest('The file needs a header row and at least one product');
  if (rows.length > 20001) throw badRequest('Import at most 20,000 rows at a time');
  const header = rows[0].map((h) => h.trim().toLowerCase());
  // US-1204: the request check skips the file (barcodes are long numbers); check every other column here.
  const bc = header.indexOf('barcode');
  if (rows.some((r) => r.some((cell, i) => i !== bc && containsPan(cell)))) {
    throw badRequest('The file contains what looks like a card number. Card numbers cannot be stored in TillCloud.');
  }
  for (const col of ['name', 'sku', 'price']) {
    if (!header.includes(col)) throw badRequest(`Missing required column "${col}"`);
  }
  const col = (r, name) => (header.indexOf(name) >= 0 ? (r[header.indexOf(name)] ?? '').trim() : '');

  const result = await tx(req, async (client) => {
    const cats = new Map((await client.query('SELECT id, lower(name) AS n FROM categories')).rows.map((c) => [c.n, c.id]));
    const defaultTax = (await client.query('SELECT id FROM tax_rates WHERE is_default LIMIT 1')).rows[0]?.id || null;
    // The optional stock column counts stock into the first store.
    const firstStore = (await client.query('SELECT id FROM stores WHERE active ORDER BY created_at LIMIT 1')).rows[0]?.id;
    const errors = [];
    let created = 0;
    let updated = 0;
    const seenSku = new Set();
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      if (r.every((v) => !v.trim())) continue;
      const line = i + 1;
      const name = col(r, 'name');
      const sku = col(r, 'sku');
      const price = Number(col(r, 'price'));
      const cost = col(r, 'cost') === '' ? 0 : Number(col(r, 'cost'));
      const rowErrors = [];
      if (!name) rowErrors.push('name is empty');
      if (!sku) rowErrors.push('sku is empty');
      if (seenSku.has(sku)) rowErrors.push('sku appears twice in the file');
      if (!Number.isFinite(price) || price < 0) rowErrors.push('price is not a valid amount');
      if (!Number.isFinite(cost) || cost < 0) rowErrors.push('cost is not a valid amount');
      const stockText = col(r, 'stock');
      const stock = stockText === '' ? null : Number(stockText);
      if (stock !== null && !(Number.isInteger(stock) && stock >= 0)) rowErrors.push('stock must be a whole number, 0 or more');
      const rpText = col(r, 'reorder_point');
      const reorderPoint = rpText === '' ? null : Number(rpText);
      if (reorderPoint !== null && !(Number.isInteger(reorderPoint) && reorderPoint >= 0)) {
        rowErrors.push('reorder_point must be a whole number, 0 or more');
      }
      if (rowErrors.length) {
        errors.push({ line, errors: rowErrors });
        continue;
      }
      seenSku.add(sku);
      if (dryRun) continue;
      const catName = col(r, 'category');
      let categoryId = catName ? cats.get(catName.toLowerCase()) : null;
      if (catName && !categoryId) {
        categoryId = (await client.query(
          'INSERT INTO categories (tenant_id, name) VALUES (current_tenant_id(), $1) RETURNING id', [catName])).rows[0].id;
        cats.set(catName.toLowerCase(), categoryId);
      }
      await client.query('SAVEPOINT row');
      try {
        const out = (await client.query(
          `INSERT INTO products (tenant_id, name, sku, barcode, price_cents, cost_cents, category_id, tax_rate_id, variant_name,
                                 track_stock, reorder_point)
           VALUES (current_tenant_id(), $1, $2, NULLIF($3, ''), $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (tenant_id, sku) DO UPDATE SET name = EXCLUDED.name, barcode = EXCLUDED.barcode,
             price_cents = EXCLUDED.price_cents, cost_cents = EXCLUDED.cost_cents,
             category_id = COALESCE(EXCLUDED.category_id, products.category_id), variant_name = EXCLUDED.variant_name,
             track_stock = products.track_stock OR $9, reorder_point = COALESCE($10, products.reorder_point),
             updated_at = now()
           RETURNING *, (xmax = 0) AS inserted`,
          [name, sku, col(r, 'barcode'), Math.round(price * 100), Math.round(cost * 100), categoryId, defaultTax, col(r, 'variant'),
            stock !== null, reorderPoint],
        )).rows[0];
        if (stock !== null && firstStore) {
          const current = (await client.query(
            'SELECT qty FROM stock_levels WHERE store_id = $1 AND product_id = $2', [firstStore, out.id])).rows[0]?.qty || 0;
          if (stock !== current) {
            await moveStock(client, { storeId: firstStore, product: out, change: stock - current,
              reason: out.inserted ? 'opening' : 'count', note: 'CSV import', memberId: req.auth.memberId, allowNegative: true });
          }
        }
        await client.query('RELEASE SAVEPOINT row');
        if (out.inserted) created++; else updated++;
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT row');
        errors.push({ line, errors: [err.code === '23505' ? 'barcode already used by another product'
          : err.status ? err.message : 'could not be saved'] });
      }
    }
    if (!dryRun) await audit(client, req, 'product.imported', 'product', '', { created, updated, errors: errors.length });
    return { dry_run: dryRun, rows: rows.length - 1, created, updated, errors };
  });
  res.json(result);
});

/** Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

export default router;
