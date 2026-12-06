// Stock keeping (EP-06). Every change goes through moveStock so that the
// quantity on hand and the movement history never disagree.
import { conflict } from './http.js';
import { sendMail } from './mailer.js';
import { config } from './config.js';
import { sqlHasPermission, sqlHasPermissionParams } from './permissions.js';
import { emitEvent } from './webhooks.js';

/**
 * Changes stock of one product in one store, inside the caller's tenant-bound
 * transaction. The upsert locks the stock row, so two tills selling the last
 * item at the same moment cannot both succeed.
 *
 * Returns { before, after, crossedReorderPoint }.
 */
/**
 * F9 (docs/failure-analysis.md): the order every caller changes several
 * products' stock in. Two transactions that lock the same stock rows in the
 * same order cannot deadlock. Plain code-point order of lowercase UUIDs, the
 * same as PostgreSQL's ORDER BY on a uuid column.
 */
export function byProductId(a, b) {
  const x = String(a).toLowerCase();
  const y = String(b).toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

export async function moveStock(client, { storeId, product, change, reason, saleId = null, memberId = null,
  note = '', allowNegative = false, purchaseOrderId = null, transferId = null }) {
  const level = (await client.query(
    `INSERT INTO stock_levels (tenant_id, store_id, product_id, qty) VALUES (current_tenant_id(), $1, $2, $3)
     ON CONFLICT (tenant_id, store_id, product_id) DO UPDATE SET qty = stock_levels.qty + EXCLUDED.qty, updated_at = now()
     RETURNING qty`, [storeId, product.id, change])).rows[0];
  const after = level.qty;
  const before = after - change;
  if (change < 0 && after < 0 && !allowNegative) {
    const label = product.variant_name ? `${product.name} (${product.variant_name})` : product.name;
    throw conflict(before > 0 ? `Only ${before} of "${label}" left in stock` : `"${label}" is out of stock`);
  }
  await client.query(
    `INSERT INTO stock_movements (tenant_id, store_id, product_id, change, qty_after, reason, note, sale_id, member_id,
                                  purchase_order_id, transfer_id)
     VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [storeId, product.id, change, after, reason, note, saleId, memberId, purchaseOrderId, transferId]);
  await emitEvent(client, 'stock.changed', { store_id: storeId, product_id: product.id, sku: product.sku, name: product.name,
    variant_name: product.variant_name || '', change, qty_before: before, qty_after: after, reason, sale_id: saleId,
    purchase_order_id: purchaseOrderId, transfer_id: transferId });
  const rp = product.reorder_point;
  return { before, after, crossedReorderPoint: rp != null && before > rp && after <= rp };
}

/**
 * US-603: emails owners and managers when items reach their reorder point.
 * Called after the transaction commits; failures are logged, never thrown,
 * because the sale has already happened.
 */
export async function sendLowStockAlert(recipients, storeName, items) {
  if (!items.length || !recipients.length) return;
  const list = items.map((i) => `  - ${i.label}: ${i.qty} left (reorder at ${i.reorder_point}`
    + `${i.reorder_qty ? `, usual order ${i.reorder_qty}` : ''})`).join('\n');
  for (const r of recipients) {
    try {
      await sendMail({
        to: r.email,
        subject: `Low stock at ${storeName}: ${items.length === 1 ? items[0].label : `${items.length} items`}`,
        text: `Hi ${r.full_name},\n\nThese items at ${storeName} have reached their reorder point:\n\n${list}\n\n`
          + `See all stock levels: ${config.appUrl}/#/inventory/low`,
      });
    } catch (err) {
      console.error('[inventory] low-stock email failed:', err.message);
    }
  }
}

/** Everyone in the current tenant who manages stock (built-in or custom role). */
export async function alertRecipients(client) {
  return (await client.query(
    `SELECT u.email, u.full_name FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.active AND ${sqlHasPermission('m', 1)}`, sqlHasPermissionParams('inventory.manage'))).rows;
}
