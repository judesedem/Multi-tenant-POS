import { Router } from 'express';
import { emailReceipt, receiptPdf, smsReceipt } from '../receipts.js';
import { throttled } from '../emailTokens.js';
import crypto from 'node:crypto';
import { requirePermission, resolveApproval } from '../auth.js';
import { HttpError, audit, badRequest, conflict, int, notFound, str, tx, uuid, date } from '../http.js';
import { storeOverrides } from './storeCatalog.js';
import { computeBasket, settlePayments, rewardBase, maxRedeemablePoints, pointsEarned, resolvePrice, applyModifiers } from '../../public/shared/calc.js';
import { movePoints } from './customers.js';
import { modifierGroupsSql } from './modifiers.js';
import { capturePending } from '../acquirer.js';
import { emitEvent } from '../webhooks.js';
import { moveStock, sendLowStockAlert, alertRecipients, byProductId } from '../inventory.js';

const router = Router();

// F9: the same sale sent twice at once (two tabs, a retry racing the first
// attempt): the second insert hits the unique key once the first commits.
// Running it again finds that sale and answers with it.
const sameSaleRecordedMeanwhile = (err) => err?.code === '23505' && err.constraint === 'sales_tenant_id_idempotency_key_key';
const METHODS = ['cash', 'card', 'mobile_money', 'other'];
const CAPTURE_WAIT_MS = 3000;

// F6: numbered from the business's own counter row, never the tenants row, so
// a plan change or renewal holding that row cannot stop the tills.
async function nextReceiptNo(client) {
  const { seq } = (await client.query(
    `INSERT INTO receipt_counters (tenant_id, seq) VALUES (current_tenant_id(), 1)
     ON CONFLICT (tenant_id) DO UPDATE SET seq = receipt_counters.seq + 1 RETURNING seq`)).rows[0];
  return `R${String(seq).padStart(6, '0')}`;
}

async function openShift(client, registerId) {
  return (await client.query('SELECT * FROM shifts WHERE register_id = $1 AND closed_at IS NULL', [registerId])).rows[0];
}

/**
 * Mock card / mobile-money gateway. A real build calls the provider here (or
 * confirms a payment the terminal already captured) and fails the sale if the
 * payment is declined (US-502, US-503).
 */
function authorizeExternalPayment(p) {
  if (p.method === 'card' || p.method === 'mobile_money') {
    if (String(p.reference || '').toUpperCase() === 'DECLINE') {
      throw new HttpError(402, `${p.method === 'card' ? 'Card' : 'Mobile money'} payment was declined`);
    }
    return p.reference || `MOCK-${p.method === 'card' ? 'CARD' : 'MOMO'}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  }
  return p.reference || '';
}

// ---------------------------------------------------------------- create sale (US-401..407, US-501, US-902)

router.post('/', requirePermission('pos.sell'), async (req, res) => {
  const b = req.body || {};
  const key = str(b.idempotency_key, { field: 'idempotency_key', required: true, max: 80 });
  const registerId = uuid(b.register_id, 'register_id');
  if (!Array.isArray(b.lines) || b.lines.length === 0) throw badRequest('The basket is empty');
  if (b.lines.length > 500) throw badRequest('Too many lines in one sale');
  if (!Array.isArray(b.payments) || b.payments.length === 0) throw badRequest('Add a payment');

  // Offline sales carry the time they were rung up on the till.
  // F11: the till's own time is kept as till_sold_at. If it is not believable
  // (a clock running fast, or older than 7 days) the server's time is used,
  // and the override is audited.
  let soldAt = new Date();
  let tillSoldAt = null;
  if (b.sold_at) {
    const t = new Date(b.sold_at);
    if (Number.isNaN(t.getTime())) throw badRequest('sold_at is not a valid time');
    tillSoldAt = t;
    if (t < Date.now() + 5 * 60_000 && t > Date.now() - 7 * 86_400_000) soldAt = t;
  }

  let pendingCapture = false;
  const result = await tx(req, async (client) => {
    // US-902: replays of the same sale (offline sync retries) return the original.
    const existing = (await client.query('SELECT id FROM sales WHERE idempotency_key = $1', [key])).rows[0];
    if (existing) return { id: existing.id, replayed: true };

    // F7: a lapsed trial or subscription stops new sales. A sale rung up
    // offline before it lapsed has already happened: it is recorded (and
    // audited), not refused and set aside on the till.
    let soldBeforeLapse = null;
    if (!req.auth.subscriptionOk) {
      const t = (await client.query(
        `SELECT CASE WHEN subscription_status = 'trialing' THEN trial_ends_at
                     ELSE LEAST(canceled_at, current_period_end) END AS lapsed_at FROM tenants`)).rows[0];
      const lapsedAt = t?.lapsed_at ? new Date(t.lapsed_at) : null;
      if (b.offline && b.sold_at && lapsedAt && soldAt < lapsedAt) soldBeforeLapse = lapsedAt;
      else {
        throw new HttpError(402, req.auth.subscriptionStatus === 'canceled'
          ? 'Your subscription has ended. Choose a plan in Settings to keep selling.'
          : 'Your free trial has ended. Choose a plan in Settings to keep selling.');
      }
    }

    const register = (await client.query('SELECT * FROM registers WHERE id = $1 AND active', [registerId])).rows[0];
    if (!register) throw notFound('Register not found');
    // F8: a sale rung up offline belongs to the shift that was open on this
    // register when it was rung up, even if that shift has been closed since
    // (its cash was in the drawer when it was counted). Otherwise, today's open shift.
    let shift = null;
    if (b.offline && b.sold_at) {
      shift = (await client.query(
        `SELECT * FROM shifts WHERE register_id = $1 AND opened_at <= $2 AND (closed_at IS NULL OR closed_at >= $2)
          ORDER BY opened_at DESC LIMIT 1`, [registerId, soldAt])).rows[0];
    }
    shift ||= await openShift(client, registerId);
    if (!shift) throw conflict('Open a shift on this register before selling');

    const ids = b.lines.map((l) => uuid(l.product_id, 'product_id'));
    const products = new Map((await client.query(
      `SELECT p.*, c.name AS category_name, t.name AS tax_name, t.rate AS tax_rate, t.inclusive AS tax_inclusive,
              ${modifierGroupsSql('p')} AS modifier_groups
         FROM products p LEFT JOIN categories c ON c.id = p.category_id
         -- US-301: the store's tax rules swap one rate for another.
         LEFT JOIN store_tax_rules sr ON sr.tax_rate_id = p.tax_rate_id
               AND sr.store_id = (SELECT store_id FROM registers WHERE id = $2)
         LEFT JOIN tax_rates t ON t.id = coalesce(sr.applied_tax_rate_id, p.tax_rate_id)
        WHERE p.id = ANY($1::uuid[])`, [ids, registerId])).rows.map((p) => [p.id, p]));

    // US-701: the customer, locked so points cannot be spent twice at once.
    let customer = null;
    if (b.customer_id) {
      customer = (await client.query('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [uuid(b.customer_id, 'customer_id')])).rows[0];
      if (!customer) throw badRequest('That customer no longer exists');
      // US-1205: erased since the basket was started (e.g. a queued offline sale): sell without them.
      if (customer.anonymised_at) customer = null;
    }
    // US-409: a table's bill. Paying it (or the last part of a split bill) closes the order.
    let tableOrder = null;
    if (b.table_order_id) {
      tableOrder = (await client.query('SELECT * FROM table_orders WHERE id = $1 FOR UPDATE', [uuid(b.table_order_id, 'table_order_id')])).rows[0];
      if (!tableOrder) throw badRequest('That table order no longer exists');
      // An offline bill that syncs after someone else closed the table still records the sale.
      if (tableOrder.status !== 'open' && !b.offline) throw conflict('This table has already been paid or cancelled');
      if (tableOrder.status !== 'open') tableOrder = { ...tableOrder, id: tableOrder.id, alreadyClosed: true };
      if (tableOrder.store_id !== register.store_id) throw badRequest('That table is in another store');
    }
    // US-306: the customer's price list, then the store's, then the product price.
    const store = (await client.query('SELECT price_list_id FROM stores WHERE id = $1', [register.store_id])).rows[0];
    const listIds = [customer?.price_list_id, store?.price_list_id].filter(Boolean);
    const lists = new Map((await client.query('SELECT id, name FROM price_lists WHERE id = ANY($1::uuid[])', [listIds])).rows
      .map((l) => [l.id, l.name]));
    for (const row of (await client.query(
      'SELECT price_list_id, product_id, price_cents FROM price_list_items WHERE price_list_id = ANY($1::uuid[]) AND product_id = ANY($2::uuid[])',
      [listIds, ids])).rows) {
      const p = products.get(row.product_id);
      p.list_prices = { ...(p.list_prices || {}), [row.price_list_id]: row.price_cents };
    }
    const pricing = { customerListId: customer?.price_list_id, storeListId: store?.price_list_id };
    // US-1402: this store's own prices and menu.
    for (const [pid, o] of await storeOverrides(client, register.store_id, ids)) {
      const p = products.get(pid);
      if (!p) continue;
      if (o.price_cents != null) p.store_price_cents = Number(o.price_cents);
      // A sale rung up offline before the item came off the menu still counts.
      if (!o.available && !b.offline) throw badRequest(`${p.name} is not on the menu in this store`);
    }

    // TE-06: a sale rung up offline keeps the price the till charged. If the
    // price changed before the sale synced, the customer has already paid the
    // old one; the difference is recorded for the manager to see.
    const offlinePriceKept = [];
    const lines = b.lines.map((l) => {
      const p = products.get(l.product_id);
      if (!p) throw badRequest('A product in the basket no longer exists');
      const qty = int(l.qty, { field: 'Quantity', min: 1, max: 100000 });
      const price = resolvePrice(p, pricing);
      // US-305: options chosen (oat milk, extra shot…), checked against the product's rules.
      const mods = applyModifiers(p, Array.isArray(l.modifier_ids) ? l.modifier_ids.map(String) : []);
      if (mods.error) throw badRequest(mods.error);
      const current = Math.max(0, price.cents + mods.extra_cents);
      let unit = current;
      if (b.offline && l.unit_price_cents !== undefined && l.unit_price_cents !== null) {
        const tillPrice = int(l.unit_price_cents, { field: 'Offline price', min: 0, max: 1_000_000_000 });
        if (tillPrice !== current) {
          offlinePriceKept.push({ product_id: p.id, sku: p.sku, till_price_cents: tillPrice, current_price_cents: current, qty });
          unit = tillPrice;
        }
      }
      return {
        product_id: p.id,
        name: p.variant_name ? `${p.name} (${p.variant_name})` : p.name,
        sku: p.sku,
        category_name: p.category_name || '',
        qty,
        unit_price_cents: unit,
        modifiers: mods.chosen.map(({ group, name, price_cents }) => ({ group, name, price_cents })),
        price_list_name: price.listId ? lists.get(price.listId) || '' : '',
        unit_cost_cents: p.cost_cents,
        discount_pct: Number(l.discount_pct) || 0,
        tax_name: p.tax_name || '',
        tax_rate: Number(p.tax_rate) || 0,
        tax_inclusive: Boolean(p.tax_inclusive),
      };
    });

    // US-502: a register with a card terminal takes cards only through payments
    // the gateway approved. A declined or unfinished card payment never makes a sale.
    const terminal = (await client.query('SELECT id FROM card_terminals WHERE register_id = $1 AND active', [registerId])).rows[0];

    const tenant = (await client.query(
      `SELECT allow_negative_stock, loyalty_enabled, loyalty_points_per_unit, loyalty_point_value_cents,
              loyalty_min_redeem_points, loyalty_max_redeem_pct, offline_card_limit_cents FROM tenants`)).rows[0];

    // US-703: any points the customer is using.
    const basketPct = Number(b.basket_discount_pct) || 0;
    const redeem = int(b.redeem_points || 0, { field: 'Points', min: 0, max: 100_000_000 });
    let rewardCents = 0;
    if (redeem) {
      if (!customer) throw badRequest('Choose the customer whose points are being used');
      const max = maxRedeemablePoints(rewardBase(lines, { basket_discount_pct: basketPct }), customer.points_balance, tenant);
      if (redeem > max) {
        throw badRequest(max ? `At most ${max} points can be used on this sale` : 'This customer cannot use points on this sale');
      }
      rewardCents = Math.round(redeem * Number(tenant.loyalty_point_value_cents));
    }

    const basket = computeBasket(lines, { basket_discount_pct: basketPct, reward_cents: rewardCents });
    const earned = customer ? pointsEarned(basket.total_cents, tenant) : 0;

    // US-403 / US-205: discounts above the role's limit need a manager's PIN.
    let approvedBy = null;
    if (basket.max_discount_pct > req.auth.discountLimitPct + 1e-9) {
      approvedBy = await resolveApproval(client, req, b.approval_pin, `give a ${basket.max_discount_pct.toFixed(0)}% discount`);
    }

    for (const p of b.payments) {
      if (!METHODS.includes(p.method)) throw badRequest(`Unknown payment method ${p.method}`);
      int(p.amount_cents, { field: 'Payment amount', min: 1, max: 1_000_000_000 });
    }
    const settled = settlePayments(basket.total_cents, b.payments);
    if (settled.overpaid_non_cash) throw badRequest('Card and mobile money payments cannot exceed the amount due');
    if (settled.balance_cents > 0) throw badRequest('Payments do not cover the total', { balance_cents: settled.balance_cents });

    const receiptNo = await nextReceiptNo(client);
    const sale = (await client.query(
      `INSERT INTO sales (tenant_id, store_id, register_id, shift_id, cashier_id, approved_by, kind, receipt_no,
                          idempotency_key, subtotal_cents, discount_cents, tax_cents, total_cents, customer_email,
                          note, offline, sold_at, customer_id, points_earned, points_redeemed, loyalty_discount_cents,
                          table_order_id, till_sold_at)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, 'sale', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       RETURNING id`,
      [register.store_id, registerId, shift.id, req.auth.memberId, approvedBy, receiptNo, key, basket.subtotal_cents,
        basket.discount_cents, basket.tax_cents, basket.total_cents, str(b.customer_email, { field: 'Email', max: 200 }) || null,
        str(b.note, { field: 'Note', max: 300 }), Boolean(b.offline), soldAt, customer?.id || null, earned, redeem, basket.reward_cents,
        tableOrder?.id || null, tillSoldAt],
    )).rows[0];
    // US-409: the last payment for a table closes its order and frees the table.
    if (tableOrder && !tableOrder.alreadyClosed && b.close_table_order !== false) {
      await client.query(`UPDATE table_orders SET status = 'paid', closed_at = now(), sale_id = $2 WHERE id = $1`, [tableOrder.id, sale.id]);
      await client.query("UPDATE kitchen_tickets SET status = 'done', done_at = now() WHERE order_id = $1 AND status = 'new'", [tableOrder.id]);
    }
    if (redeem) {
      await movePoints(client, { customerId: customer.id, change: -redeem, reason: 'redeem', saleId: sale.id,
        note: receiptNo, memberId: req.auth.memberId });
    }
    if (earned) {
      await movePoints(client, { customerId: customer.id, change: earned, reason: 'earn', saleId: sale.id,
        note: receiptNo, memberId: req.auth.memberId });
    }

    for (const l of basket.lines) {
      await client.query(
        `INSERT INTO sale_lines (tenant_id, sale_id, product_id, name, sku, category_name, qty, unit_price_cents,
                                 unit_cost_cents, discount_cents, tax_name, tax_rate, tax_inclusive, tax_cents, total_cents,
                                 price_list_name, modifiers)
         VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [sale.id, l.product_id, l.name, l.sku, l.category_name, l.qty, l.unit_price_cents, l.unit_cost_cents,
          l.discount_cents, l.tax_name, l.tax_rate, l.tax_inclusive, l.tax_cents, l.total_cents, l.price_list_name,
          JSON.stringify(l.modifiers)]);
    }
    for (const p of settled.payments) {
      // US-503: a mobile money payment confirmed by the provider is linked to
      // its request, which can then never pay for another sale.
      let momo = null;
      if (p.method === 'mobile_money' && p.momo_request_id) {
        momo = (await client.query('SELECT * FROM momo_requests WHERE id = $1 FOR UPDATE',
          [uuid(p.momo_request_id, 'momo_request_id')])).rows[0];
        if (!momo) throw badRequest('That mobile money payment was not found');
        if (momo.status !== 'successful') throw new HttpError(402, 'That mobile money payment has not been confirmed');
        if (momo.sale_id) throw conflict('That mobile money payment has already been used for another sale');
        if (momo.amount_cents !== p.amount_cents) throw badRequest('The mobile money amount does not match the payment');
        await client.query('UPDATE momo_requests SET sale_id = $2, updated_at = now() WHERE id = $1', [momo.id, sale.id]);
      }
      // US-903: a card taken while offline is captured now that the gateway can
      // be reached. Over the business's offline limit, it is flagged instead:
      // the sale has already happened, so it is recorded either way.
      if (p.method === 'card' && b.offline && p.offline_card) {
        const over = p.amount_cents > tenant.offline_card_limit_cents;
        await client.query(
          `INSERT INTO payments (tenant_id, sale_id, method, amount_cents, change_cents, reference, capture_status, capture_error)
           VALUES (current_tenant_id(), $1, 'card', $2, 0, $3, $4, $5)`,
          [sale.id, p.amount_cents, str(p.reference, { field: 'Reference', max: 100 }), over ? 'failed' : 'pending',
            over ? 'Taken offline above the business\'s offline card limit' : '']);
        pendingCapture = pendingCapture || !over;
        continue;
      }
      let intent = null;
      if (p.method === 'card' && (terminal || p.intent_id)) {
        if (!p.intent_id) throw new HttpError(402, 'Take card payments on the card terminal');
        intent = (await client.query('SELECT * FROM card_payment_intents WHERE id = $1 FOR UPDATE', [uuid(p.intent_id, 'intent_id')])).rows[0];
        if (!intent) throw badRequest('That card payment was not found');
        if (intent.status !== 'succeeded') {
          throw new HttpError(402, intent.status === 'processing' ? 'The card payment has not been approved yet'
            : ['refunding', 'refunded'].includes(intent.status) ? 'That card payment was not used in time and has been refunded to the customer'
              : `The card payment was not approved${intent.failure_reason ? `: ${intent.failure_reason}` : ''}`);
        }
        if (intent.sale_id) throw conflict('That card payment has already been used for another sale');
        if (intent.register_id !== registerId) throw badRequest('That card payment was taken on another register');
        if (Number(intent.amount_cents) !== p.amount_cents) throw badRequest('The card amount does not match the payment');
        await client.query('UPDATE card_payment_intents SET sale_id = $2, updated_at = now() WHERE id = $1', [intent.id, sale.id]);
      }
      await client.query(
        `INSERT INTO payments (tenant_id, sale_id, method, amount_cents, change_cents, reference, momo_request_id, intent_id, card_brand, card_last4)
         VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [sale.id, p.method, p.amount_cents, p.change_cents, momo ? momo.provider_ref : intent ? intent.gateway_ref : authorizeExternalPayment(p),
          momo?.id || null, intent?.id || null, intent?.card_brand || '', intent?.card_last4 || '']);
    }
    // US-601: take sold items out of this store's stock. A sale made while the
    // till was offline has already happened, so it may take stock below zero.
    const allowNegative = tenant.allow_negative_stock;
    const soldQty = new Map();
    for (const l of basket.lines) soldQty.set(l.product_id, (soldQty.get(l.product_id) || 0) + l.qty);
    const lowStock = [];
    // F9: always in product id order, so two transactions touching the same
    // products lock them in the same order and cannot deadlock.
    for (const [productId, qty] of [...soldQty].sort(([a], [b]) => byProductId(a, b))) {
      const p = products.get(productId);
      if (!p.track_stock) continue;
      const move = await moveStock(client, { storeId: register.store_id, product: p, change: -qty, reason: 'sale',
        saleId: sale.id, memberId: req.auth.memberId, allowNegative: allowNegative || Boolean(b.offline) });
      if (move.crossedReorderPoint) {
        lowStock.push({ label: p.variant_name ? `${p.name} (${p.variant_name})` : p.name, qty: move.after,
          reorder_point: p.reorder_point, reorder_qty: p.reorder_qty });
      }
    }
    const alert = lowStock.length ? {
      items: lowStock,
      recipients: await alertRecipients(client),
      store: (await client.query('SELECT name FROM stores WHERE id = $1', [register.store_id])).rows[0].name,
    } : null;

    if (approvedBy && approvedBy !== req.auth.memberId) {
      await audit(client, req, 'sale.discount_approved', 'sale', sale.id, { approved_by: approvedBy, pct: basket.max_discount_pct });
    }
    if (tillSoldAt && tillSoldAt.getTime() !== soldAt.getTime()) {
      await audit(client, req, 'sale.sold_at_adjusted', 'sale', sale.id,
        { till_sold_at: tillSoldAt.toISOString(), recorded_sold_at: soldAt.toISOString(), register_id: registerId });
    }
    if (shift.closed_at) {
      await audit(client, req, 'sale.late_offline', 'sale', sale.id,
        { shift_id: shift.id, sold_at: soldAt.toISOString(), shift_closed_at: new Date(shift.closed_at).toISOString(), total_cents: basket.total_cents });
    }
    if (soldBeforeLapse) {
      await audit(client, req, 'sale.offline_before_lapse', 'sale', sale.id,
        { sold_at: soldAt.toISOString(), lapsed_at: soldBeforeLapse.toISOString(), subscription_status: req.auth.subscriptionStatus });
    }
    if (offlinePriceKept.length) {
      await audit(client, req, 'sale.offline_price_kept', 'sale', sale.id, { sold_at: soldAt.toISOString(), lines: offlinePriceKept });
    }
    if (b.customer_email) {
      await audit(client, req, 'receipt.emailed', 'sale', sale.id, { to: b.customer_email });
    }
    // US-1002: queued in this transaction, so the event exists if and only if the sale does.
    await emitEvent(client, 'sale.created', await loadSale(client, sale.id));
    return { id: sale.id, replayed: false, alert };
  }, { retries: 2, retryOn: sameSaleRecordedMeanwhile });
  // US-407: sent once the sale is committed, and not again for a replay.
  if (b.customer_email && !result.replayed) {
    tx(req, (c) => receiptFor(c, result.id))
      .then((r) => emailReceipt(String(b.customer_email).trim(), r.sale, r.tenant, r.timezone))
      .catch((err) => console.error('[receipt] email failed', err.message));
  }
  if (result.alert) sendLowStockAlert(result.alert.recipients, result.alert.store, result.alert.items);

  // US-903: try to capture offline card payments straight away; the
  // background job retries any the gateway could not take yet.
  // F5: a slow gateway does not hold up the answer to the till: wait at most
  // CAPTURE_WAIT_MS, and let the capture finish (or the job retry it) after.
  if (pendingCapture) {
    const capture = capturePending({ saleId: result.id }).catch(() => {});
    await Promise.race([capture, new Promise((r) => { setTimeout(r, CAPTURE_WAIT_MS).unref(); })]);
  }
  const sale = await tx(req, (client) => loadSale(client, result.id));
  res.status(result.replayed ? 200 : 201).json({ ...sale, replayed: result.replayed });
});

async function loadSale(client, id) {
  const sale = (await client.query(
    `SELECT s.*, st.name AS store_name, r.name AS register_name, u.full_name AS cashier_name,
            c.name AS customer_name, c.points_balance AS customer_points
       FROM sales s
       JOIN stores st ON st.id = s.store_id
       JOIN registers r ON r.id = s.register_id
       JOIN memberships m ON m.id = s.cashier_id
       JOIN users u ON u.id = m.user_id
       LEFT JOIN customers c ON c.id = s.customer_id
      WHERE s.id = $1`, [id])).rows[0];
  if (!sale) throw notFound('Sale not found');
  sale.lines = (await client.query('SELECT * FROM sale_lines WHERE sale_id = $1 ORDER BY ctid', [id])).rows;
  sale.payments = (await client.query('SELECT * FROM payments WHERE sale_id = $1', [id])).rows;
  sale.refunds = (await client.query(
    'SELECT id, receipt_no, total_cents, sold_at FROM sales WHERE original_sale_id = $1 ORDER BY sold_at', [id])).rows;
  if (sale.kind === 'sale') {
    const refunded = (await client.query(
      `SELECT rl.original_line_id, -sum(rl.qty)::int AS qty
         FROM sale_lines rl JOIN sales r ON r.id = rl.sale_id
        WHERE r.original_sale_id = $1 GROUP BY rl.original_line_id`, [id])).rows;
    const map = new Map(refunded.map((r) => [r.original_line_id, r.qty]));
    for (const l of sale.lines) l.refunded_qty = map.get(l.id) || 0;
  }
  return sale;
}

// ---------------------------------------------------------------- list & detail

router.get('/', requirePermission('sales.view'), async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const from = date(req.query.from, null);
  const to = date(req.query.to, today);
  const q = req.query.q ? `%${String(req.query.q).toUpperCase()}%` : null;
  const rows = await tx(req, async (c) => (await c.query(
    `SELECT s.id, s.kind, s.receipt_no, s.total_cents, s.discount_cents, s.tax_cents, s.sold_at, s.offline,
            st.name AS store_name, r.name AS register_name, u.full_name AS cashier_name,
            (SELECT string_agg(DISTINCT p.method, ', ') FROM payments p WHERE p.sale_id = s.id) AS methods,
            EXISTS (SELECT 1 FROM sales x WHERE x.original_sale_id = s.id) AS has_refund
       FROM sales s
       JOIN stores st ON st.id = s.store_id
       JOIN registers r ON r.id = s.register_id
       JOIN memberships m ON m.id = s.cashier_id
       JOIN users u ON u.id = m.user_id
       CROSS JOIN (SELECT timezone FROM tenants) t
      WHERE ($1::date IS NULL OR (s.sold_at AT TIME ZONE store_tz(s.store_id))::date >= $1::date)
        AND (s.sold_at AT TIME ZONE store_tz(s.store_id))::date <= $2::date
        AND ($3::text IS NULL OR s.receipt_no LIKE $3)
        AND ($4::text IS NULL OR s.kind = $4)
      ORDER BY s.sold_at DESC LIMIT 500`,
    [from, to, q, ['sale', 'refund'].includes(req.query.kind) ? req.query.kind : null])).rows);
  res.json(rows);
});

// US-903: card payments taken offline that could not be captured, or are
// still waiting for the gateway, until someone follows them up.
router.get('/payment-issues', requirePermission('sales.view'), async (req, res) => {
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT p.id, p.amount_cents, p.capture_status, p.capture_error, p.capture_attempts, p.reference,
            s.id AS sale_id, s.receipt_no, s.sold_at, st.name AS store_name, u.full_name AS cashier_name
       FROM payments p JOIN sales s ON s.id = p.sale_id JOIN stores st ON st.id = s.store_id
       JOIN memberships m ON m.id = s.cashier_id JOIN users u ON u.id = m.user_id
      WHERE p.capture_status <> 'captured' AND p.resolved_at IS NULL ORDER BY s.sold_at DESC`)).rows));
});

router.post('/payments/:id/resolve', requirePermission('sales.refund'), async (req, res) => {
  const id = uuid(req.params.id);
  const note = str(req.body?.note, { field: 'What happened', required: true, max: 300 });
  await tx(req, async (c) => {
    const p = (await c.query("SELECT * FROM payments WHERE id = $1 AND capture_status = 'failed' AND resolved_at IS NULL", [id])).rows[0];
    if (!p) throw conflict('Only a failed card payment that is not resolved yet can be resolved');
    await c.query('UPDATE payments SET resolved_at = now(), resolved_by = $2, resolution_note = $3 WHERE id = $1', [id, req.auth.memberId, note]);
    await audit(c, req, 'payment.issue_resolved', 'sale', p.sale_id, { payment_id: id, amount_cents: p.amount_cents, note });
  });
  res.status(204).end();
});

// ---------------------------------------------------------------- ledger (TE-02)

// The sales ledger in order, for sync, integrations and audits: events after a cursor.
router.get('/ledger', requirePermission('reports.view'), async (req, res) => {
  const after = Math.max(0, Number(req.query.after) || 0);
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 1000);
  const events = await tx(req, async (c) => (await c.query(
    `SELECT seq, event_type, sale_id, store_id, register_id, amount_cents, occurred_at, recorded_at, payload, hash
       FROM sales_ledger WHERE seq > $1 ORDER BY seq LIMIT $2`, [after, limit])).rows);
  res.json({ events, next: events.length ? events.at(-1).seq : after, more: events.length === limit });
});

/**
 * Checks the ledger: the hash chain is unbroken and gapless, every sale has
 * its event, and net sales from the ledger equal net sales from the sales
 * table, in total and day by day.
 */
export async function verifyLedger(c) {
  const chain = (await c.query(
    `WITH l AS (SELECT *, lag(hash) OVER (ORDER BY seq) AS before, lag(seq) OVER (ORDER BY seq) AS prev_seq FROM sales_ledger)
     SELECT count(*)::int AS events,
            count(*) FILTER (WHERE hash <> ledger_hash(prev_hash, tenant_id, seq, event_type, amount_cents, occurred_at, payload))::int AS bad_hash,
            count(*) FILTER (WHERE prev_hash <> coalesce(before, '')
                                OR seq <> coalesce(prev_seq, 0) + 1)::int AS broken_links,
            min(seq) FILTER (WHERE hash <> ledger_hash(prev_hash, tenant_id, seq, event_type, amount_cents, occurred_at, payload)
                                OR prev_hash <> coalesce(before, '') OR seq <> coalesce(prev_seq, 0) + 1) AS first_bad_seq
       FROM l`)).rows[0];
  const recon = (await c.query(
    `SELECT (SELECT coalesce(sum(total_cents), 0) FROM sales)::bigint AS sales_net_cents,
            (SELECT coalesce(sum(amount_cents), 0) FROM sales_ledger WHERE event_type IN ('sale.completed', 'refund.completed'))::bigint AS ledger_net_cents,
            (SELECT count(*) FROM sales s WHERE NOT EXISTS (SELECT 1 FROM sales_ledger l WHERE l.sale_id = s.id
                AND l.event_type IN ('sale.completed', 'refund.completed')))::int AS sales_missing_events`)).rows[0];
  const mismatched = (await c.query(
    `SELECT coalesce(a.day, b.day)::text AS day, coalesce(a.v, 0)::bigint AS sales_cents, coalesce(b.v, 0)::bigint AS ledger_cents
       FROM (SELECT (sold_at AT TIME ZONE 'UTC')::date AS day, sum(total_cents) AS v FROM sales GROUP BY 1) a
       FULL JOIN (SELECT (occurred_at AT TIME ZONE 'UTC')::date AS day, sum(amount_cents) AS v FROM sales_ledger
                   WHERE event_type IN ('sale.completed', 'refund.completed') GROUP BY 1) b ON b.day = a.day
      WHERE coalesce(a.v, 0) <> coalesce(b.v, 0) ORDER BY 1`)).rows;
  const ok = chain.bad_hash === 0 && chain.broken_links === 0 && recon.sales_missing_events === 0
    && recon.sales_net_cents === recon.ledger_net_cents && mismatched.length === 0;
  return { ok, ...chain, ...recon, mismatched_days: mismatched };
}
router.get('/ledger/verify', requirePermission('reports.view'), async (req, res) => {
  res.json(await tx(req, (c) => verifyLedger(c)));
});

async function receiptFor(c, id) {
  const sale = await loadSale(c, id);
  const tenant = (await c.query('SELECT name, currency, locale, address, phone, receipt_header, receipt_footer FROM tenants')).rows[0];
  const timezone = (await c.query('SELECT store_tz($1) AS tz', [sale.store_id])).rows[0].tz;
  return { sale, tenant, timezone };
}

// US-407: the receipt as an A4 PDF, or sent again by email or text.
router.get('/:id/receipt.pdf', requirePermission('sales.view'), async (req, res) => {
  const id = uuid(req.params.id);
  const { sale, tenant, timezone } = await tx(req, (c) => receiptFor(c, id));
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="${sale.receipt_no}.pdf"`);
  res.send(receiptPdf(sale, tenant, timezone));
});

router.post('/:id/receipt', requirePermission('pos.sell'), async (req, res) => {
  const id = uuid(req.params.id);
  const email = str(req.body?.email, { field: 'Email', max: 200 });
  const phone = str(req.body?.phone, { field: 'Phone', max: 40 });
  if (Boolean(email) === Boolean(phone)) throw badRequest('Give an email address or a phone number');
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw badRequest('Enter a valid email address');
  // Receipts cannot be used to flood an inbox or run up an SMS bill.
  if (throttled(`receipt:${id}`, 5)) throw new HttpError(429, 'This receipt has been sent several times. Try again later.');
  const { sale, tenant, timezone } = await tx(req, (c) => receiptFor(c, id));
  if (email) await emailReceipt(email, sale, tenant, timezone);
  else {
    const sent = await smsReceipt(phone, sale, tenant, timezone);
    if (sent.status !== 'delivered') throw badRequest(sent.error || 'The message could not be sent');
  }
  await tx(req, (c) => audit(c, req, email ? 'receipt.emailed' : 'receipt.sms', 'sale', id, { to: email || phone }));
  res.json({ ok: true });
});

router.get('/:id', requirePermission('sales.view'), async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, (c) => loadSale(c, id)));
});

// ---------------------------------------------------------------- refunds (US-405)

router.post('/:id/refund', requirePermission('pos.sell'), async (req, res) => {
  const id = uuid(req.params.id);
  const b = req.body || {};
  const registerId = uuid(b.register_id, 'register_id');
  const method = METHODS.includes(b.method) ? b.method : 'cash';
  const reason = str(b.reason, { field: 'Reason', required: true, max: 200 });
  // Returned items go back on the shelf unless they are damaged.
  const restock = b.restock === undefined ? true : Boolean(b.restock);
  if (!Array.isArray(b.lines) || !b.lines.length) throw badRequest('Choose at least one item to refund');

  const refundId = await tx(req, async (client) => {
    const original = await loadSale(client, id);
    if (original.kind !== 'sale') throw badRequest('Only sales can be refunded');
    const register = (await client.query('SELECT * FROM registers WHERE id = $1', [registerId])).rows[0];
    if (!register) throw notFound('Register not found');
    const shift = await openShift(client, registerId);
    if (!shift) throw conflict('Open a shift on this register before refunding');

    // Refunds always need someone with refund + approve rights (US-205).
    const approvedBy = req.auth.permissions.includes('sales.refund')
      ? req.auth.memberId
      : await resolveApproval(client, req, b.approval_pin, 'refund a sale');

    const refundLines = [];
    for (const rl of b.lines) {
      const line = original.lines.find((l) => l.id === rl.line_id);
      if (!line) throw badRequest('A refund line does not belong to this sale');
      const qty = int(rl.qty, { field: 'Refund quantity', min: 1, max: 100000 });
      const remaining = line.qty - line.refunded_qty;
      if (qty > remaining) throw badRequest(`Only ${remaining} of "${line.name}" can still be refunded`);
      // Refund the exact share of what the customer paid, including discounts and tax.
      const share = (cents) => -Math.round((cents * qty) / line.qty);
      refundLines.push({ ...line, original_line_id: line.id, qty: -qty, discount_cents: share(line.discount_cents),
        tax_cents: share(line.tax_cents), total_cents: share(line.total_cents) });
    }
    const total = refundLines.reduce((s, l) => s + l.total_cents, 0);
    const tax = refundLines.reduce((s, l) => s + l.tax_cents, 0);
    const discount = refundLines.reduce((s, l) => s + l.discount_cents, 0);
    const subtotal = refundLines.reduce((s, l) => s + l.qty * l.unit_price_cents, 0);

    const receiptNo = await nextReceiptNo(client);
    const refund = (await client.query(
      `INSERT INTO sales (tenant_id, store_id, register_id, shift_id, cashier_id, approved_by, kind, original_sale_id,
                          receipt_no, idempotency_key, subtotal_cents, discount_cents, tax_cents, total_cents, note, customer_id)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, 'refund', $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [register.store_id, registerId, shift.id, req.auth.memberId, approvedBy, id, receiptNo,
        b.idempotency_key || crypto.randomUUID(), subtotal, discount, tax, total, reason, original.customer_id])).rows[0];

    // US-703: take back points earned on the refunded part, and give back
    // points that paid for it, in proportion to the value refunded so far.
    if (original.customer_id && (original.points_earned || original.points_redeemed)) {
      const originalGross = original.lines.reduce((s, l) => s + l.qty * l.unit_price_cents, 0);
      const refundedQty = new Map(original.lines.map((l) => [l.id, l.refunded_qty]));
      for (const l of refundLines) refundedQty.set(l.original_line_id, refundedQty.get(l.original_line_id) - l.qty);
      const refundedGross = original.lines.reduce((s, l) => s + refundedQty.get(l.id) * l.unit_price_cents, 0);
      const share = originalGross ? refundedGross / originalGross : 1;
      const takeBack = Math.round(original.points_earned * share) - original.points_earned_reversed;
      const giveBack = Math.round(original.points_redeemed * share) - original.points_redeemed_returned;
      if (giveBack) {
        await movePoints(client, { customerId: original.customer_id, change: giveBack, reason: 'refund', saleId: refund.id,
          note: `${receiptNo}: points used on ${original.receipt_no}`, memberId: req.auth.memberId });
      }
      if (takeBack) {
        await movePoints(client, { customerId: original.customer_id, change: -takeBack, reason: 'refund', saleId: refund.id,
          note: `${receiptNo}: points earned on ${original.receipt_no}`, memberId: req.auth.memberId });
      }
      await client.query(
        `UPDATE sales SET points_earned_reversed = points_earned_reversed + $2,
                          points_redeemed_returned = points_redeemed_returned + $3 WHERE id = $1`, [id, takeBack, giveBack]);
    }
    for (const l of refundLines) {
      await client.query(
        `INSERT INTO sale_lines (tenant_id, sale_id, product_id, original_line_id, name, sku, category_name, qty,
                                 unit_price_cents, unit_cost_cents, discount_cents, tax_name, tax_rate, tax_inclusive,
                                 tax_cents, total_cents, price_list_name, modifiers)
         VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [refund.id, l.product_id, l.original_line_id, l.name, l.sku, l.category_name, l.qty, l.unit_price_cents,
          l.unit_cost_cents, l.discount_cents, l.tax_name, l.tax_rate, l.tax_inclusive, l.tax_cents, l.total_cents,
          l.price_list_name || '', JSON.stringify(l.modifiers || [])]);
    }
    await client.query(
      `INSERT INTO payments (tenant_id, sale_id, method, amount_cents, reference)
       VALUES (current_tenant_id(), $1, $2, $3, $4)`, [refund.id, method, total, `REFUND ${original.receipt_no}`]);
    if (restock) {
      const ids = [...new Set(refundLines.map((l) => l.product_id).filter(Boolean))];
      const tracked = new Map((await client.query(
        'SELECT * FROM products WHERE id = ANY($1::uuid[]) AND track_stock', [ids])).rows.map((p) => [p.id, p]));
      for (const l of [...refundLines].sort((a, b) => byProductId(a.product_id, b.product_id))) { // F9: id order
        const p = tracked.get(l.product_id);
        if (p) {
          await moveStock(client, { storeId: register.store_id, product: p, change: -l.qty, reason: 'refund',
            saleId: refund.id, memberId: req.auth.memberId });
        }
      }
    }
    await audit(client, req, 'sale.refunded', 'sale', id,
      { refund_id: refund.id, receipt_no: receiptNo, total_cents: total, reason, approved_by: approvedBy, restocked: restock });
    await emitEvent(client, 'sale.refunded', { original_sale_id: id, original_receipt_no: original.receipt_no,
      refund: await loadSale(client, refund.id) });
    return refund.id;
  }, { retries: 2 }); // F9: a deadlock victim runs again (database work only)
  res.status(201).json(await tx(req, (c) => loadSale(c, refundId)));
});

// ---------------------------------------------------------------- voids (US-406)

// A basket that is abandoned before payment is never saved as a sale, but the
// void is logged so managers can spot patterns.
router.post('/void', requirePermission('pos.sell'), async (req, res) => {
  const b = req.body || {};
  const details = {
    reason: str(b.reason, { field: 'Reason', max: 200 }) || 'not given',
    lines: Array.isArray(b.lines) ? b.lines.slice(0, 100) : [],
    total_cents: Number(b.total_cents) || 0,
  };
  const registerId = b.register_id ? uuid(b.register_id) : null;
  await tx(req, async (client) => {
    await audit(client, req, 'basket.voided', 'register', registerId || '', details);
    // TE-02: the void is also an event in the sales ledger.
    await client.query('SELECT ledger_record_void($1, $2)', [registerId, { ...details, cashier_id: req.auth.memberId }]);
  });
  res.status(204).end();
});

// ---------------------------------------------------------------- removed lines (US-402)

// Lines taken out of a basket before payment. The till sends them when it can.
router.post('/line-removals', requirePermission('pos.sell'), async (req, res) => {
  const list = req.body?.removals;
  if (!Array.isArray(list) || !list.length || list.length > 100) throw badRequest('Send between 1 and 100 removals');
  const removals = list.map((r) => ({
    product_id: uuid(r?.product_id, 'product_id'),
    register_id: uuid(r?.register_id, 'register_id'),
    qty: int(r?.qty, { field: 'Quantity', min: 1, max: 100000 }),
    at: Number.isNaN(Date.parse(r?.at)) ? null : new Date(r.at).toISOString(),
  }));
  await tx(req, async (c) => {
    for (const r of removals) {
      const p = (await c.query('SELECT name, variant_name FROM products WHERE id = $1', [r.product_id])).rows[0];
      await audit(c, req, 'basket.line_removed', 'product', r.product_id,
        { product: p ? [p.name, p.variant_name].filter(Boolean).join(' ') : 'deleted product', qty: r.qty, register_id: r.register_id, removed_at: r.at });
    }
  });
  res.status(204).end();
});

// ---------------------------------------------------------------- held baskets (US-404)

router.get('/held/list', requirePermission('pos.sell'), async (req, res) => {
  const registerId = uuid(req.query.register_id, 'register_id');
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT h.*, u.full_name AS cashier_name FROM held_baskets h
       JOIN memberships m ON m.id = h.cashier_id JOIN users u ON u.id = m.user_id
      WHERE h.register_id = $1 ORDER BY h.created_at`, [registerId])).rows));
});

router.post('/held', requirePermission('pos.sell'), async (req, res) => {
  const registerId = uuid(req.body?.register_id, 'register_id');
  const label = str(req.body?.label, { field: 'Label', max: 60 }) || `Basket ${new Date().toLocaleTimeString()}`;
  if (!req.body?.payload || typeof req.body.payload !== 'object') throw badRequest('Nothing to hold');
  const row = await tx(req, async (c) => (await c.query(
    `INSERT INTO held_baskets (tenant_id, register_id, cashier_id, label, payload)
     VALUES (current_tenant_id(), $1, $2, $3, $4) RETURNING *`,
    [registerId, req.auth.memberId, label, req.body.payload])).rows[0]);
  res.status(201).json(row);
});

router.delete('/held/:id', requirePermission('pos.sell'), async (req, res) => {
  const id = uuid(req.params.id);
  const row = await tx(req, async (c) => (await c.query('DELETE FROM held_baskets WHERE id = $1 RETURNING *', [id])).rows[0]);
  if (!row) throw notFound('Held basket not found (someone may have recalled it)');
  res.json(row);
});

export default router;
