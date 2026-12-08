// US-1205: what we hold about a business's customer, and erasing it.
//
// Personal data about a customer can be in: the customer record; receipt
// email addresses on sales; mobile money phone numbers; audit log entries
// about the customer or about receipts emailed to them; webhook payloads
// queued or sent; and held (parked) baskets. Points and consent history are
// kept, as they hold no contact details once the customer is anonymised, and
// sales stay (businesses must keep financial records) but no longer point to
// anyone identifiable.
import { withAdmin } from './db.js';
import { HttpError } from './http.js';

const REDACTED = 'Erased customer';

/** Everything about one customer, for an access request. Runs in the tenant's transaction. */
export async function collectPersonalData(client, customerId) {
  const customer = (await client.query(
    `SELECT id, name, phone, email, notes, marketing_consent, consent_updated_at, points_balance, created_at, updated_at, anonymised_at
       FROM customers WHERE id = $1`, [customerId])).rows[0];
  if (!customer) throw new HttpError(404, 'Customer not found');
  const q = async (sql, params = [customerId]) => (await client.query(sql, params)).rows;
  return {
    generated_at: new Date().toISOString(),
    business: (await q('SELECT name, address, phone FROM tenants', []))[0],
    customer,
    marketing_consent_history: await q(
      'SELECT consented, source, created_at FROM customer_consent_events WHERE customer_id = $1 ORDER BY created_at'),
    loyalty_points_history: await q(
      `SELECT l.change, l.balance_after, l.reason, l.created_at, s.receipt_no FROM loyalty_ledger l
         LEFT JOIN sales s ON s.id = l.sale_id WHERE l.customer_id = $1 ORDER BY l.created_at`),
    purchases: await q(
      `SELECT s.receipt_no, s.kind, s.sold_at, st.name AS store, s.total_cents, s.customer_email,
              (SELECT json_agg(json_build_object('item', sl.name, 'qty', sl.qty, 'total_cents', sl.total_cents) ORDER BY sl.id)
                 FROM sale_lines sl WHERE sl.sale_id = s.id) AS items,
              (SELECT json_agg(json_build_object('method', p.method, 'amount_cents', p.amount_cents)) FROM payments p WHERE p.sale_id = s.id) AS payments
         FROM sales s JOIN stores st ON st.id = s.store_id WHERE s.customer_id = $1 ORDER BY s.sold_at`),
    mobile_money_payments: await q(
      `SELECT m.phone, m.network, m.amount_cents, m.status, m.created_at FROM momo_requests m
         JOIN sales s ON s.id = m.sale_id WHERE s.customer_id = $1 ORDER BY m.created_at`),
  };
}

/**
 * Anonymises a customer everywhere. Runs as the privileged role because audit
 * entries are otherwise unchangeable; every statement is limited to the
 * business explicitly. Returns what was changed.
 */
export async function eraseCustomer({ tenantId, customerId, requestId, actorName, memberId }) {
  return withAdmin(async (c) => {
    const cu = (await c.query('SELECT * FROM customers WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [tenantId, customerId])).rows[0];
    if (!cu) throw new HttpError(404, 'Customer not found');
    if (cu.anonymised_at) throw new HttpError(409, 'This customer has already been erased');
    const run = async (sql, params) => (await c.query(sql, params)).rowCount;
    const outcome = {};
    const note = `Personal data erased on request ${requestId}`;

    // Unspent points go with the identity they belonged to.
    if (cu.points_balance > 0) {
      await c.query(
        `INSERT INTO loyalty_ledger (tenant_id, customer_id, change, balance_after, reason, note, member_id)
         VALUES ($1, $2, $3, 0, 'adjust', $4, $5)`, [tenantId, customerId, -cu.points_balance, note, memberId]);
    }
    outcome.points_forfeited = cu.points_balance;
    outcome.receipt_emails_removed = await run(
      `UPDATE sales SET customer_email = NULL WHERE tenant_id = $1 AND customer_email IS NOT NULL
          AND (customer_id = $2 OR ($3 <> '' AND lower(customer_email) = $3))`, [tenantId, customerId, cu.email]);
    outcome.mobile_money_numbers_masked = await run(
      `UPDATE momo_requests m SET phone = '•••' || right(m.phone, 3) WHERE m.tenant_id = $1 AND m.phone NOT LIKE '•••%'
          AND (m.sale_id IN (SELECT id FROM sales WHERE tenant_id = $1 AND customer_id = $2)
               OR ($3 <> '' AND right(regexp_replace(m.phone, '\\D', '', 'g'), 9) = right($3, 9)))`,
      [tenantId, customerId, cu.phone_digits]);
    outcome.audit_entries_redacted = await run(
      `UPDATE audit_log SET details = jsonb_build_object('redacted', $3::text)
        WHERE tenant_id = $1 AND ((entity = 'customer' AND entity_id = $2::text)
           OR ($4 <> '' AND action = 'receipt.emailed' AND lower(details->>'to') = $4)
           OR ($5 <> '' AND action = 'receipt.sms' AND right(regexp_replace(details->>'to', '\\D', '', 'g'), 9) = right($5, 9)))`,
      [tenantId, customerId, note, cu.email, cu.phone_digits || '']);
    outcome.webhook_payloads_redacted = await run(
      `UPDATE webhook_deliveries SET payload = jsonb_build_object('id', payload->'id', 'type', payload->'type', 'redacted', true)
        WHERE tenant_id = $1 AND payload::text LIKE '%' || $2::text || '%'`, [tenantId, customerId]);
    outcome.held_baskets_removed = await run(
      `DELETE FROM held_baskets WHERE tenant_id = $1 AND payload::text LIKE '%' || $2::text || '%'`, [tenantId, customerId]);
    // Earlier requests from the same person: keep that they happened, not who.
    outcome.earlier_exports_deleted = await run(
      `UPDATE data_requests SET export = NULL WHERE tenant_id = $1 AND customer_id = $2 AND export IS NOT NULL`, [tenantId, customerId]);
    await c.query(`UPDATE data_requests SET subject_name = $3, subject_contact = '' WHERE tenant_id = $1 AND customer_id = $2`,
      [tenantId, customerId, REDACTED]);
    await c.query(
      `UPDATE customers SET name = $3, phone = '', phone_digits = '', email = '', notes = '', marketing_consent = false,
              consent_updated_at = now(), points_balance = 0, price_list_id = NULL, anonymised_at = now(), updated_at = now()
        WHERE tenant_id = $1 AND id = $2`, [tenantId, customerId, REDACTED]);
    outcome.customer_anonymised = true;
    // Completing the request is part of the same transaction as the erasure.
    await c.query(`UPDATE data_requests SET status = 'completed', completed_at = now(), completed_by = $3, outcome = $4
                    WHERE tenant_id = $1 AND id = $2`, [tenantId, requestId, memberId, outcome]);
    await c.query(
      `INSERT INTO audit_log (tenant_id, member_id, actor_name, action, entity, entity_id, details)
       VALUES ($1, $2, $3, 'data_request.customer_erased', 'data_request', $4, $5)`,
      [tenantId, memberId, actorName, String(requestId), outcome]);
    return outcome;
  });
}
