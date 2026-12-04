// Basket maths shared by the till (browser) and the API (Node).
// All money is integer minor units (cents/pesewas/kobo). The server always
// recomputes totals with this function; the browser uses it for live preview.

const round = (n) => Math.round(n);

/**
 * @param {Array<{qty:number, unit_price_cents:number, discount_pct?:number,
 *                tax_rate?:number, tax_inclusive?:boolean}>} lines
 * @param {{basket_discount_pct?:number}} options
 */
export function computeBasket(lines, { basket_discount_pct = 0 } = {}) {
  const basketPct = clampPct(basket_discount_pct);
  const out = { lines: [], subtotal_cents: 0, discount_cents: 0, tax_cents: 0, total_cents: 0, max_discount_pct: 0 };

  for (const line of lines) {
    const qty = Number(line.qty) || 0;
    const gross = round(line.unit_price_cents * qty);
    const linePct = clampPct(line.discount_pct || 0);
    const lineDisc = round((gross * linePct) / 100);
    const basketDisc = round(((gross - lineDisc) * basketPct) / 100);
    const discount = lineDisc + basketDisc;
    const net = gross - discount;
    const rate = Number(line.tax_rate) || 0;
    let tax;
    let total;
    if (line.tax_inclusive) {
      tax = round(net - net / (1 + rate));
      total = net;
    } else {
      tax = round(net * rate);
      total = net + tax;
    }
    const effectivePct = gross > 0 ? (discount / gross) * 100 : 0;
    out.lines.push({ ...line, gross_cents: gross, discount_cents: discount, tax_cents: tax, total_cents: total });
    out.subtotal_cents += gross;
    out.discount_cents += discount;
    out.tax_cents += tax;
    out.total_cents += total;
    out.max_discount_pct = Math.max(out.max_discount_pct, effectivePct);
  }
  return out;
}

/** Cash payments may exceed what is owed (change is given); other tenders may not. */
export function settlePayments(totalCents, payments) {
  let remaining = totalCents;
  const settled = [];
  const nonCash = payments.filter((p) => p.method !== 'cash');
  const cash = payments.filter((p) => p.method === 'cash');
  for (const p of nonCash) {
    const amount = Math.round(Number(p.amount_cents) || 0);
    settled.push({ ...p, amount_cents: amount, change_cents: 0 });
    remaining -= amount;
  }
  for (const p of cash) {
    const amount = Math.round(Number(p.amount_cents) || 0);
    const change = Math.max(0, amount - Math.max(0, remaining));
    settled.push({ ...p, amount_cents: amount, change_cents: change });
    remaining -= amount - change;
  }
  const paid = settled.reduce((s, p) => s + p.amount_cents - p.change_cents, 0);
  return {
    payments: settled,
    paid_cents: paid,
    balance_cents: totalCents - paid,
    change_cents: settled.reduce((s, p) => s + p.change_cents, 0),
    overpaid_non_cash: nonCash.reduce((s, p) => s + (Number(p.amount_cents) || 0), 0) > totalCents,
  };
}

function clampPct(v) {
  const n = Number(v) || 0;
  return Math.min(100, Math.max(0, n));
}

export function formatMoney(cents, currency = 'USD', locale = undefined) {
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format((cents || 0) / 100);
  } catch {
    return `${currency} ${((cents || 0) / 100).toFixed(2)}`;
  }
}
