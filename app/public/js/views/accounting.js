// US-1003: Settings → Accounting. Chart-of-accounts mapping, Xero or
// QuickBooks connection (simulated), the daily journal per store with its
// posting state, posting by hand or automatically, and a CSV export.
import { api, download } from '../api.js';
import { esc, money, toast, errorToast, fmtDateTime, localToday, modal, confirmDialog } from '../ui.js';

const STATE = { posted: ['Posted', 'ok'], unposted: ['Not posted', ''], changed: ['Changed since posting', 'warn'], failed: ['Failed', 'danger'] };

export async function accountingTab(el) {
  let s = await api('/accounting');
  let from = localToday(-13);
  let to = localToday(-1);

  function draw() {
    const keys = Object.keys(s.accounts);
    el.innerHTML = `
      <div class="grid-2">
        <section class="card stack">
          <h2>Accounting software</h2>
          ${s.provider ? `<p>Connected to <b>${esc(s.provider_name)}</b>: ${esc(s.external_org)}<br><span class="muted small">since ${fmtDateTime(s.connected_at)}</span></p>
              <label class="checkbox"><input type="checkbox" data-auto ${s.auto_post ? 'checked' : ''}> Post each day's journal automatically after
                <select data-hour style="width:auto">${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${h === s.posting_hour ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}</select></label>
              <div class="row"><button class="btn" data-disconnect>Disconnect</button></div>`
            : `<p class="muted">Connect your accounting software to post a journal of each day's sales, or download the journal as CSV to import it yourself.</p>
              <div class="row">${s.providers.map((p) => `<button class="btn primary" data-connect="${p.key}">Connect ${esc(p.name)}</button>`).join('')}</div>`}
          <p class="muted small">One journal per store per day. Posting is safe to repeat: a day is never booked twice, and if it changes later
            (an offline sale arriving), only the difference is posted as a correction.</p>
        </section>
        <section class="card stack">
          <h2>Chart of accounts</h2>
          <form data-map class="stack">
            <div class="table-wrap"><table><thead><tr><th>Posts</th><th>Account code</th><th>Account name</th></tr></thead><tbody>
              ${keys.map((k) => `<tr><td>${esc(s.labels[k])}</td><td><input name="${k}.code" value="${esc(s.accounts[k].code)}" required maxlength="20" style="width:6rem"></td>
                <td><input name="${k}.name" value="${esc(s.accounts[k].name)}" required maxlength="80"></td></tr>`).join('')}
            </tbody></table></div>
            ${s.categories.length ? `<details><summary>Revenue by category (optional)</summary>
              <p class="muted small">Leave blank to post the category's sales to the main sales account.</p>
              <div class="table-wrap"><table><tbody>${s.categories.map((c) => `<tr><td>${esc(c.name)}</td>
                <td><input name="cat.${c.id}.code" placeholder="${esc(s.accounts.revenue.code)}" value="${esc(s.category_accounts[c.id]?.code || '')}" maxlength="20" style="width:6rem"></td>
                <td><input name="cat.${c.id}.name" placeholder="${esc(s.accounts.revenue.name)}" value="${esc(s.category_accounts[c.id]?.name || '')}" maxlength="80"></td></tr>`).join('')}
              </tbody></table></div></details>` : ''}
            <div class="row end"><button class="btn primary">Save mapping</button></div>
          </form>
        </section>
      </div>
      <section class="card" style="margin-top:1rem">
        <div class="row between"><h2>Daily journals</h2>
          <form class="row" data-range>
            <label class="field"><span>From</span><input type="date" name="from" value="${from}"></label>
            <label class="field"><span>To</span><input type="date" name="to" value="${to}"></label>
            <button class="btn" style="align-self:flex-end">Show</button>
            <button class="btn" type="button" data-csv style="align-self:flex-end">Download CSV</button>
            ${s.provider ? '<button class="btn primary" type="button" data-post style="align-self:flex-end">Post these days</button>' : ''}
          </form></div>
        <div data-days><div class="empty">Loading…</div></div>
      </section>`;
    bind();
    days();
  }

  async function days() {
    try {
      const rows = await api(`/accounting/days?from=${from}&to=${to}`);
      el.querySelector('[data-days]').innerHTML = rows.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Day</th><th>Store</th><th class="num">Sales</th><th class="num">Journal total</th><th>Status</th><th>Postings</th><th></th></tr></thead>
        <tbody>${rows.map((d) => `<tr><td class="nowrap">${d.date}</td><td>${esc(d.store_name)}</td><td class="num">${d.sales}${d.refunds ? ` <span class="muted small">+${d.refunds} refunds</span>` : ''}</td>
          <td class="num">${money(d.total_cents)}</td><td><span class="badge ${STATE[d.status][1]}">${STATE[d.status][0]}</span></td>
          <td class="small">${d.postings.map((p) => `<div><code>${esc(p.reference)}</code> ${p.status === 'posted' ? `→ ${esc(p.external_id)}` : `<span class="text-danger">${esc(p.error || p.status)}</span>`}</div>`).join('')}</td>
          <td><button class="btn sm ghost" data-view="${d.store_id}|${d.date}">Journal</button></td></tr>`).join('')}</tbody></table></div>`
        : '<div class="empty">No sales in these days.</div>';
    } catch (err) {
      errorToast(err);
    }
  }

  async function view(storeId, date) {
    const j = await api(`/accounting/journal?store_id=${storeId}&date=${date}`);
    modal({
      title: `Journal: ${j.store_name}, ${date}`,
      wide: true,
      body: `<p class="muted small">${j.sales} sales, ${j.refunds} refunds.</p>
        <div class="table-wrap"><table><thead><tr><th>Account</th><th>Description</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead>
        <tbody>${j.lines.map((l) => `<tr><td><code>${esc(l.account_code)}</code> ${esc(l.account_name)}</td><td class="small">${esc(l.description)}</td>
          <td class="num">${l.debit_cents ? money(l.debit_cents) : ''}</td><td class="num">${l.credit_cents ? money(l.credit_cents) : ''}</td></tr>`).join('')}
          <tr><td colspan="2"><b>Total</b></td><td class="num"><b>${money(j.debit_cents)}</b></td><td class="num"><b>${money(j.credit_cents)}</b></td></tr></tbody></table></div>`,
    });
  }

  function bind() {
    const $ = (q) => el.querySelector(q);
    el.querySelectorAll('[data-connect]').forEach((b) => b.addEventListener('click', async () => {
      try {
        await api('/accounting/connect', { method: 'POST', body: { provider: b.dataset.connect } });
        s = await api('/accounting');
        toast(`Connected to ${s.provider_name}`, 'ok');
        draw();
      } catch (err) { errorToast(err); }
    }));
    $('[data-disconnect]')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Disconnect', `Stop posting to ${s.provider_name}? Journals already posted stay there.`, { confirmText: 'Disconnect', danger: true }))) return;
      await api('/accounting/disconnect', { method: 'POST' }).catch(errorToast);
      s = await api('/accounting');
      draw();
    });
    const saveSettings = async (extra = {}) => {
      const f = $('[data-map]');
      const v = Object.fromEntries(new FormData(f));
      const accounts = {};
      const category_accounts = {};
      for (const [k, val] of Object.entries(v)) {
        const parts = k.split('.');
        if (parts[0] === 'cat') (category_accounts[parts[1]] ||= {})[parts[2]] = val;
        else (accounts[parts[0]] ||= {})[parts[1]] = val;
      }
      await api('/accounting', { method: 'PUT', body: { accounts, category_accounts, auto_post: $('[data-auto]')?.checked || false,
        posting_hour: Number($('[data-hour]')?.value ?? s.posting_hour), ...extra } });
      s = await api('/accounting');
    };
    $('[data-map]').addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await saveSettings(); toast('Mapping saved', 'ok'); draw(); } catch (err) { errorToast(err); }
    });
    $('[data-auto]')?.addEventListener('change', () => saveSettings().then(() => toast('Saved', 'ok')).catch(errorToast));
    $('[data-hour]')?.addEventListener('change', () => saveSettings().then(() => toast('Saved', 'ok')).catch(errorToast));
    $('[data-range]').addEventListener('submit', (e) => {
      e.preventDefault();
      from = e.target.from.value;
      to = e.target.to.value;
      days();
    });
    $('[data-csv]').addEventListener('click', () => download(`/accounting/export?from=${from}&to=${to}`, `sales-journal-${from}-to-${to}.csv`).catch(errorToast));
    $('[data-post]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      try {
        const r = await api('/accounting/post', { method: 'POST', body: { from, to } });
        const n = (st) => r.results.filter((x) => x.status === st).length;
        toast(r.results.length ? `${n('posted')} posted${n('failed') ? `, ${n('failed')} failed` : ''}` : 'Everything is already posted', n('failed') ? 'error' : 'ok');
        days();
      } catch (err) { errorToast(err); } finally { e.target.disabled = false; }
    });
    $('[data-days]').addEventListener('click', (e) => {
      const b = e.target.closest('[data-view]');
      if (b) { const [sid, d] = b.dataset.view.split('|'); view(sid, d).catch(errorToast); }
    });
  }

  draw();
}
