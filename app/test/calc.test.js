import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeBasket, settlePayments } from '../public/shared/calc.js';

test('exclusive tax is added on top of the discounted price', () => {
  const b = computeBasket([{ qty: 2, unit_price_cents: 1000, tax_rate: 0.15, discount_pct: 10 }]);
  assert.equal(b.subtotal_cents, 2000);
  assert.equal(b.discount_cents, 200);
  assert.equal(b.tax_cents, 270);
  assert.equal(b.total_cents, 2070);
});

test('inclusive tax is extracted from the price, total unchanged', () => {
  const b = computeBasket([{ qty: 1, unit_price_cents: 1150, tax_rate: 0.15, tax_inclusive: true }]);
  assert.equal(b.total_cents, 1150);
  assert.equal(b.tax_cents, 150);
});

test('basket discount applies after line discounts and reports the max effective percent', () => {
  const b = computeBasket([
    { qty: 1, unit_price_cents: 1000, discount_pct: 10 },
    { qty: 1, unit_price_cents: 1000 },
  ], { basket_discount_pct: 10 });
  assert.equal(b.discount_cents, 100 + 90 + 100);
  assert.ok(Math.abs(b.max_discount_pct - 19) < 1e-9);
});

test('cash overpayment produces change; card cannot overpay', () => {
  const s = settlePayments(1250, [{ method: 'card', amount_cents: 1000 }, { method: 'cash', amount_cents: 500 }]);
  assert.equal(s.balance_cents, 0);
  assert.equal(s.change_cents, 250);
  assert.equal(settlePayments(1000, [{ method: 'card', amount_cents: 1200 }]).overpaid_non_cash, true);
  assert.equal(settlePayments(1000, [{ method: 'cash', amount_cents: 900 }]).balance_cents, 100);
});
