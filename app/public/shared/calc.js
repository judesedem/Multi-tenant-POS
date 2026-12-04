// Basket maths shared by the till (browser) and the API (Node).
// All money is integer minor units (cents/pesewas/kobo). The server always
// recomputes totals with this function; the browser uses it for live preview.

const round = (n) => Math.round(n);

/**
 * @param {Array<{qty:number, unit_price_cents:number, discount_pct?:number,
 *                tax_rate?:number, tax_inclusive?:boolean}>} lines
 * @param {{basket_discount_pct?:number, reward_cents?:number}} options
 *   reward_cents: a fixed amount off (loyalty points, US-703), shared across
 *   the lines in proportion to their value after other discounts and taken
 *   before tax. It never counts towards max_discount_pct, which is about
 *   discounts staff give.
 */
export function computeBasket(lines, { basket_discount_pct = 0, reward_cents = 0 } = {}) {
  const basketPct = clampPct(basket_discount_pct);
  const out = { lines: [], subtotal_cents: 0, discount_cents: 0, reward_cents: 0, tax_cents: 0, total_cents: 0, max_discount_pct: 0 };

  const prepared = lines.map((line) => {
    const qty = Number(line.qty) || 0;
    const gross = round(line.unit_price_cents * qty);
    const lineDisc = round((gross * clampPct(line.discount_pct || 0)) / 100);
    const basketDisc = round(((gross - lineDisc) * basketPct) / 100);
    return { line, gross, staffDiscount: lineDisc + basketDisc, net: gross - lineDisc - basketDisc };
  });
  const netTotal = prepared.reduce((s, p) => s + p.net, 0);
  const reward = Math.min(Math.max(0, round(Number(reward_cents) || 0)), netTotal);
  let rewardLeft = reward;
  prepared.forEach((p, i) => {
    const last = i === prepared.length - 1;
    p.reward = last ? rewardLeft : Math.min(rewardLeft, round(netTotal ? (reward * p.net) / netTotal : 0));
    rewardLeft -= p.reward;
  });

  for (const { line, gross, staffDiscount, reward: lineReward } of prepared) {
    const discount = staffDiscount + lineReward;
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
    const effectivePct = gross > 0 ? (staffDiscount / gross) * 100 : 0;
    out.lines.push({ ...line, gross_cents: gross, discount_cents: discount, reward_cents: lineReward, tax_cents: tax, total_cents: total });
    out.subtotal_cents += gross;
    out.discount_cents += discount;
    out.reward_cents += lineReward;
    out.tax_cents += tax;
    out.total_cents += total;
    out.max_discount_pct = Math.max(out.max_discount_pct, effectivePct);
  }
  return out;
}

/** Net value after staff discounts and before tax: the base for the points cap. */
export function rewardBase(lines, { basket_discount_pct = 0 } = {}) {
  return computeBasket(lines, { basket_discount_pct }).lines.reduce((s, l) => s + l.gross_cents - l.discount_cents, 0);
}

/**
 * US-703: the most points a customer may use on this basket under the
 * business's rules (balance, minimum, and maximum share of the basket).
 */
export function maxRedeemablePoints(baseCents, balance, rules) {
  if (!rules?.loyalty_enabled || balance < rules.loyalty_min_redeem_points) return 0;
  const value = Number(rules.loyalty_point_value_cents);
  const capCents = Math.floor((baseCents * rules.loyalty_max_redeem_pct) / 100);
  const max = Math.min(balance, Math.floor(capCents / value));
  return max >= rules.loyalty_min_redeem_points ? max : 0;
}

/** Points earned on what the customer paid (total after discounts). */
export function pointsEarned(totalCents, rules) {
  if (!rules?.loyalty_enabled || totalCents <= 0) return 0;
  return Math.floor((totalCents / 100) * Number(rules.loyalty_points_per_unit));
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

/**
 * US-306: the price a product sells at. `list_prices` maps price list id to
 * price; the customer's list wins over the store's, and a product missing
 * from both sells at its normal price. Returns { cents, listId }.
 */
export function resolvePrice(product, { customerListId = null, storeListId = null } = {}) {
  const lp = product.list_prices || {};
  if (customerListId && lp[customerListId] != null) return { cents: lp[customerListId], listId: customerListId };
  // US-1402: the store's own price beats the store's price list.
  if (product.store_price_cents != null) return { cents: product.store_price_cents, listId: null, storeOverride: true };
  if (storeListId && lp[storeListId] != null) return { cents: lp[storeListId], listId: storeListId };
  return { cents: product.price_cents, listId: null };
}

/**
 * US-305: check the options chosen for a product against its modifier groups
 * (product.modifier_groups: [{ id, name, required, multiple, options: [{ id, name, price_cents }] }]).
 * Returns { error } or { chosen: [{ id, group, name, price_cents }], extra_cents }.
 */
export function applyModifiers(product, modifierIds = []) {
  const groups = product.modifier_groups || [];
  const wanted = new Set(modifierIds);
  const chosen = [];
  for (const g of groups) {
    const picked = g.options.filter((o) => wanted.has(o.id));
    picked.forEach((o) => wanted.delete(o.id));
    if (g.required && !picked.length) return { error: `Choose ${g.name.toLowerCase()} for ${product.name}` };
    if (!g.multiple && picked.length > 1) return { error: `Choose only one ${g.name.toLowerCase()} for ${product.name}` };
    for (const o of picked) chosen.push({ id: o.id, group: g.name, name: o.name, price_cents: o.price_cents });
  }
  if (wanted.size) return { error: `An option chosen for ${product.name} is no longer available` };
  return { chosen, extra_cents: chosen.reduce((s, o) => s + o.price_cents, 0) };
}
