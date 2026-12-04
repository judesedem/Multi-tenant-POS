// US-806: cross-store comparison and a basic forecast from previous periods.
//
// The forecast is deliberately simple and explainable: each future day is the
// weighted average of the same weekday over the previous weeks (recent weeks
// count more), nudged by the recent trend (last 4 weeks against the 4 before,
// half-weighted and capped at ±25%). The same method run on the past week,
// using only what came before it, gives the accuracy shown next to it.

const DAY = 86_400_000;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const weekday = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay();

/** Trend factor from daily history (oldest first): last 28 days against the 28 before. */
export function trendFactor(history) {
  if (history.length < 56) return 1;
  const sum = (xs) => xs.reduce((s, r) => s + r.net_cents, 0);
  const recent = sum(history.slice(-28));
  const before = sum(history.slice(-56, -28));
  if (before <= 0) return 1;
  const raw = Math.min(1.25, Math.max(0.75, recent / before));
  return 1 + (raw - 1) / 2;
}

/**
 * history: [{ day: 'YYYY-MM-DD', net_cents, transactions }] for consecutive days, oldest first,
 * ending the day before `start`. Returns `horizon` days from `start`.
 */
export function forecastDays(history, { start, horizon = 14, weeks = 8 } = {}) {
  const trend = trendFactor(history);
  const byWeekday = new Map();
  for (const r of history) {
    const w = weekday(r.day);
    if (!byWeekday.has(w)) byWeekday.set(w, []);
    byWeekday.get(w).push(r);
  }
  const out = [];
  for (let i = 0; i < horizon; i++) {
    const day = addDays(start, i);
    const same = (byWeekday.get(weekday(day)) || []).slice(-weeks);
    // Weights 1..n, the most recent week weighing most.
    const wsum = (same.length * (same.length + 1)) / 2;
    const avg = (k) => (same.length ? same.reduce((s, r, j) => s + r[k] * (j + 1), 0) / wsum : 0);
    const net = avg('net_cents') * trend;
    const mean = same.length ? same.reduce((s, r) => s + r.net_cents, 0) / same.length : 0;
    const sd = same.length > 1 ? Math.sqrt(same.reduce((s, r) => s + (r.net_cents - mean) ** 2, 0) / (same.length - 1)) : 0;
    out.push({
      day,
      weekday: weekday(day),
      net_cents: Math.round(net),
      transactions: Math.round(avg('transactions') * trend),
      low_cents: Math.max(0, Math.round(net - sd)),
      high_cents: Math.round(net + sd),
      based_on_weeks: same.length,
    });
  }
  return { trend, days: out };
}

/**
 * Accuracy over the last `days` of history: forecast them from what came
 * before, and compare. Accuracy is 100 − the mean absolute percentage error,
 * over days that had sales.
 */
export function backtest(history, { days = 7, weeks = 8 } = {}) {
  if (history.length < days + 7) return null;
  const past = history.slice(0, -days);
  const actual = history.slice(-days);
  const { days: predicted } = forecastDays(past, { start: actual[0].day, horizon: days, weeks });
  const rows = actual.map((a, i) => ({ day: a.day, actual_cents: a.net_cents, forecast_cents: predicted[i].net_cents }));
  const scored = rows.filter((r) => r.actual_cents > 0);
  if (!scored.length) return { rows, accuracy_pct: null };
  const mape = scored.reduce((s, r) => s + Math.abs(r.forecast_cents - r.actual_cents) / r.actual_cents, 0) / scored.length;
  return { rows, accuracy_pct: Math.max(0, Math.round(1000 * (1 - mape)) / 10) };
}

/**
 * Staffing guide: expected sales per hour for each weekday, from the average
 * over the previous weeks (times the trend), and the staff that implies at a
 * given number of sales one person can serve in an hour.
 * hourly: [{ weekday, hour, transactions }] summed over `weeks` weeks.
 */
export function staffingGuide(hourly, { weeks = 8, perStaffHour = 20, trend = 1 } = {}) {
  const grid = Array.from({ length: 7 }, (_, w) => ({ weekday: w, hours: [] }));
  for (const r of hourly) {
    const expected = (r.transactions / weeks) * trend;
    if (expected < 0.5) continue;
    grid[r.weekday].hours.push({ hour: r.hour, expected_transactions: Math.round(expected * 10) / 10,
      staff: Math.max(1, Math.ceil(expected / perStaffHour)) });
  }
  for (const g of grid) {
    g.hours.sort((a, b) => a.hour - b.hour);
    g.peak = g.hours.reduce((m, h) => (h.expected_transactions > (m?.expected_transactions ?? -1) ? h : m), null);
    g.staff_hours = g.hours.reduce((s, h) => s + h.staff, 0);
  }
  return grid;
}

/**
 * Stock cover: units expected to sell over the horizon from the daily rate of
 * the last `window` days (times the trend), days of cover left, and a
 * suggested order to last the horizon and stay above the reorder point.
 */
export function stockCover(products, { horizon = 14, window = 28, trend = 1 } = {}) {
  return products.map((p) => {
    const rate = (p.sold / window) * trend;
    const need = Math.ceil(rate * horizon);
    const available = p.qty + (p.incoming || 0);
    const cover = rate > 0 ? Math.floor((Math.max(0, p.qty) / rate) * 10) / 10 : null;
    const order = Math.max(0, need + (p.reorder_point || 0) - available);
    return { ...p, daily_rate: Math.round(rate * 100) / 100, forecast_units: need, days_of_cover: cover,
      runs_out: cover != null && cover < horizon, suggested_order: order };
  }).sort((a, b) => (a.days_of_cover ?? Infinity) - (b.days_of_cover ?? Infinity));
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export { addDays };
