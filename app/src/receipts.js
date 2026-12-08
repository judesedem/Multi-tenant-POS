// US-407: a recorded sale as a receipt to email, text or download (A4 PDF).
import { formatMoney } from '../public/shared/calc.js';
import { pdfReport } from './pdf.js';
import { sendMail } from './mailer.js';
import { sendSms } from './sms.js';

const METHOD = { cash: 'Cash', card: 'Card', mobile_money: 'Mobile money' };

function parts(sale, tenant, timezone) {
  // The PDF fonts have no cedi or naira sign, so amounts carry the currency once.
  const amount = (c) => (c / 100).toFixed(2);
  const when = new Date(sale.sold_at).toLocaleString(tenant.locale || 'en-GB', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' });
  const rows = sale.lines.map((l) => ({ item: l.name, qty: l.qty, price: amount(l.unit_price_cents), total: amount(l.total_cents) }));
  const sums = [['Subtotal', sale.subtotal_cents]];
  if (sale.discount_cents) sums.push(['Discounts', -Math.abs(sale.discount_cents) * Math.sign(sale.total_cents || 1)]);
  if (sale.tax_cents) sums.push(['Tax', sale.tax_cents]);
  sums.push(['TOTAL', sale.total_cents]);
  for (const p of sale.payments) sums.push([METHOD[p.method] || p.method, p.amount_cents]);
  const change = sale.payments.reduce((s, p) => s + (p.change_cents || 0), 0);
  if (change) sums.push(['Change', change]);
  const title = `${sale.kind === 'refund' ? 'Refund' : 'Receipt'} ${sale.receipt_no}`;
  return { amount, when, rows, sums, title };
}

export function receiptPdf(sale, tenant, timezone) {
  const { amount, when, rows, sums, title } = parts(sale, tenant, timezone);
  return pdfReport({
    portrait: true,
    title: tenant.receipt_header || tenant.name,
    lines: [tenant.address, tenant.phone, title, `${when} - ${sale.store_name}`, `Amounts in ${tenant.currency}.`].filter(Boolean),
    columns: [{ key: 'item', label: 'Item' }, { key: 'qty', label: 'Qty', align: 'right' },
      { key: 'price', label: 'Price', align: 'right' }, { key: 'total', label: 'Total', align: 'right' }],
    rows: [...rows, ...sums.map(([item, c], i) => ({ _total: i === 0, item, total: amount(c) }))],
    footer: tenant.receipt_footer,
  });
}

export async function emailReceipt(to, sale, tenant, timezone) {
  const { amount, when, rows, sums, title } = parts(sale, tenant, timezone);
  await sendMail({
    to,
    subject: `${title} from ${tenant.name}`,
    text: [tenant.receipt_header || tenant.name, `${title}, ${when}`, '',
      ...rows.map((r) => `${r.qty} x ${r.item}  ${r.total}`), '',
      ...sums.map(([k, c]) => `${k}: ${tenant.currency} ${amount(c)}`), '', tenant.receipt_footer].join('\n'),
    attachments: [{ filename: `${sale.receipt_no}.pdf`, contentType: 'application/pdf', content: receiptPdf(sale, tenant, timezone) }],
  });
}

export function smsReceipt(to, sale, tenant, timezone) {
  const { when, title } = parts(sale, tenant, timezone);
  const items = sale.lines.reduce((s, l) => s + Math.abs(l.qty), 0);
  return sendSms({ to, text: `${tenant.name}: ${title}, ${when}. ${items} item${items === 1 ? '' : 's'}, total ${formatMoney(sale.total_cents, tenant.currency)}.` });
}
