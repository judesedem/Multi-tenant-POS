// US-705: email and SMS campaigns. Build a segment by last visit and spend,
// see who it reaches (only customers who agreed to marketing), write the
// message, send, then follow delivery and how many customers came back.
import { api } from '../api.js';
import { state } from '../state.js';
import { esc, money, toCents, fromCents, toast, errorToast, fmtDateTime, confirmDialog, modal } from '../ui.js';
import { helpLink } from '../help.js';

const STATUS = { draft: ['Draft', ''], scheduled: ['Scheduled', 'warn'], sending: ['Sending', 'warn'], sent: ['Sent', 'ok'], cancelled: ['Stopped', ''] };
const MSG = { queued: ['Queued', ''], sent: ['Sending', 'warn'], delivered: ['Delivered', 'ok'], failed: ['Failed', 'danger'],
  bounced: ['Bounced', 'danger'], skipped: ['Skipped', ''] };

export async function render(root, [id] = []) {
  if (id === 'new') return editor(root, null);
  if (id) return detail(root, id);
  root.innerHTML = `
    <div class="row between"><div><a href="#/customers" class="muted small">← Customers</a><h1>Campaigns ${helpLink('campaigns', 'Campaign help')}</h1></div>
      <a class="btn primary" href="#/campaigns/new">New campaign</a></div>
    <div data-list><div class="empty">Loading…</div></div>`;
  try {
    const rows = await api('/campaigns');
    root.querySelector('[data-list]').innerHTML = rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Campaign</th><th>Channel</th><th>Segment</th><th>Status</th><th class="num">Recipients</th>
        <th class="num">Delivered</th><th class="num">Came back</th><th>Sent</th></tr></thead>
      <tbody>${rows.map((c) => `<tr class="clickable" data-open="${c.id}">
        <td><b>${esc(c.name)}</b></td><td>${c.channel === 'sms' ? 'SMS' : 'Email'}</td><td class="small">${esc(c.segment_text)}</td>
        <td><span class="badge ${STATUS[c.status][1]}">${STATUS[c.status][0]}</span></td>
        <td class="num">${c.stats.recipients || '—'}</td>
        <td class="num">${c.stats.recipients ? `${c.stats.delivered} <span class="muted small">${c.stats.delivery_rate_pct}%</span>` : '—'}</td>
        <td class="num">${c.sent_at ? c.stats.returned : '—'}</td><td class="nowrap">${fmtDateTime(c.sent_at)}</td></tr>`).join('')}</tbody></table></div>`
      : `<div class="card empty">No campaigns yet. Bring back customers you have not seen for a while, or thank your best ones.
          Only customers who agreed to marketing are ever messaged.</div>`;
    root.querySelector('[data-list]').addEventListener('click', (e) => {
      const r = e.target.closest('[data-open]');
      if (r) location.hash = `#/campaigns/${r.dataset.open}`;
    });
  } catch (err) {
    errorToast(err);
  }
}

async function editor(root, existing) {
  const s = existing?.segment || { not_visited_for_days: 30 };
  const stores = state.me.stores;
  const amount = (c) => (c == null ? '' : fromCents(c));
  root.innerHTML = `
    <a href="#/campaigns" class="muted small">← Campaigns</a>
    <h1>${existing ? `Edit ${esc(existing.name)}` : 'New campaign'}</h1>
    <form data-f class="grid-2">
      <div class="card stack">
        <h2>Who</h2>
        <div class="row"><label class="field grow"><span>Visited in the last (days)</span><input name="visited_within_days" type="number" min="1" value="${s.visited_within_days ?? ''}"></label>
          <label class="field grow"><span>Not visited for (days)</span><input name="not_visited_for_days" type="number" min="1" value="${s.not_visited_for_days ?? ''}"></label></div>
        <div class="row"><label class="field grow"><span>Spent at least</span><input name="min_spend" inputmode="decimal" value="${amount(s.min_spend_cents)}"></label>
          <label class="field grow"><span>Spent at most</span><input name="max_spend" inputmode="decimal" value="${amount(s.max_spend_cents)}"></label>
          <label class="field grow"><span>Spend over the last (days)</span><input name="spend_within_days" type="number" min="1" placeholder="All time" value="${s.spend_within_days ?? ''}"></label></div>
        <div class="row"><label class="field grow"><span>At least this many visits</span><input name="min_visits" type="number" min="0" value="${s.min_visits ?? ''}"></label>
          ${stores.length > 1 ? `<label class="field grow"><span>Shopped at</span><select name="store_id"><option value="">Any store</option>
            ${stores.map((x) => `<option value="${x.id}" ${x.id === s.store_id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>` : ''}</div>
        <div data-preview class="muted">Working out who this reaches…</div>
      </div>
      <div class="card stack">
        <h2>What</h2>
        <label class="field"><span>Campaign name (only you see it)</span><input name="name" required maxlength="80" value="${esc(existing?.name || '')}" placeholder="e.g. We miss you, March"></label>
        <fieldset class="field"><legend>Send by</legend>
          <label class="radio"><input type="radio" name="channel" value="email" ${existing?.channel !== 'sms' ? 'checked' : ''}> Email</label>
          <label class="radio"><input type="radio" name="channel" value="sms" ${existing?.channel === 'sms' ? 'checked' : ''}> SMS</label></fieldset>
        <label class="field" data-subject><span>Subject</span><input name="subject" maxlength="150" value="${esc(existing?.subject || '')}"></label>
        <label class="field"><span>Message</span><textarea name="body" rows="6" required>${esc(existing?.body || 'Hi {{first_name}}, we have not seen you for a while! Come back this week for 10% off. You have {{points}} points waiting. {{business}}')}</textarea></label>
        <p class="muted small">Personalise with {{first_name}}, {{name}}, {{points}} and {{business}}. An opt-out link is added to every message. <span data-count></span></p>
        <p class="error" data-err></p>
        <div class="row end"><a class="btn" href="#/campaigns">Cancel</a><button class="btn primary">Save draft</button></div>
      </div>
    </form>`;
  const f = root.querySelector('[data-f]');
  const body = () => {
    const v = Object.fromEntries(new FormData(f));
    const num = (x) => (x === '' || x == null ? undefined : Number(x));
    return { name: v.name, channel: v.channel, subject: v.subject, body: v.body, segment: {
      visited_within_days: num(v.visited_within_days), not_visited_for_days: num(v.not_visited_for_days),
      min_spend_cents: v.min_spend ? toCents(v.min_spend) : undefined, max_spend_cents: v.max_spend ? toCents(v.max_spend) : undefined,
      spend_within_days: num(v.spend_within_days), min_visits: num(v.min_visits), store_id: v.store_id || undefined } };
  };
  let timer;
  const preview = async () => {
    const b = body();
    f.querySelector('[data-subject]').hidden = b.channel === 'sms';
    const len = [...b.body].length;
    f.querySelector('[data-count]').textContent = b.channel === 'sms' ? `${len} characters before the opt-out link (${len + 40 <= 160 ? 1 : Math.ceil((len + 40) / 153)} SMS each).` : '';
    try {
      const p = await api('/campaigns/preview', { method: 'POST', body: { channel: b.channel, segment: b.segment } });
      f.querySelector('[data-preview]').innerHTML = `
        <p><b>${p.recipients} customer${p.recipients === 1 ? '' : 's'}</b> will get this message (${esc(p.segment_text)}).</p>
        <p class="small">${p.matching} match. ${p.no_consent} have not agreed to marketing and are left out${p.unreachable ? `; ${p.unreachable} have no ${b.channel === 'sms' ? 'mobile number' : 'email address'}` : ''}.</p>
        ${p.sample.length ? `<ul class="small">${p.sample.map((x) => `<li>${esc(x.name)}: ${x.visits} visits, ${money(x.spent_cents)}${x.last_visit ? `, last ${fmtDateTime(x.last_visit)}` : ''}</li>`).join('')}</ul>` : ''}`;
    } catch (err) {
      f.querySelector('[data-preview]').innerHTML = `<p class="error">${esc(err.message)}</p>`;
    }
  };
  f.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(preview, 300); });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const c = await api(existing ? `/campaigns/${existing.id}` : '/campaigns', { method: existing ? 'PUT' : 'POST', body: body() });
      toast('Campaign saved', 'ok');
      location.hash = `#/campaigns/${c.id}`;
    } catch (err) {
      f.querySelector('[data-err]').textContent = err.message;
    }
  });
  preview();
}

async function detail(root, id) {
  let c;
  try {
    c = await api(`/campaigns/${id}`);
  } catch (err) {
    errorToast(err);
    return;
  }
  const st = c.stats;
  const tile = (label, value, note = '') => `<div class="kpi"><div class="label">${label}</div><div class="value">${value}</div>${note ? `<div class="muted small">${note}</div>` : ''}</div>`;
  root.innerHTML = `
    <div class="row between"><div><a href="#/campaigns" class="muted small">← Campaigns</a>
      <h1>${esc(c.name)} <span class="badge ${STATUS[c.status][1]}">${STATUS[c.status][0]}</span></h1>
      <p class="muted">${c.channel === 'sms' ? 'SMS' : 'Email'} to customers who ${esc(c.segment_text)}${c.sent_at ? ` · ${c.status === 'scheduled' ? 'goes out' : 'sent'} ${fmtDateTime(c.sent_at)}` : ''}</p></div>
      <div class="row">
        ${c.status === 'draft' ? '<button class="btn" data-edit>Edit</button><button class="btn danger" data-del>Delete</button><button class="btn primary" data-send>Send…</button>' : ''}
        ${['scheduled', 'sending'].includes(c.status) ? `<button class="btn danger" data-stop>${c.status === 'scheduled' ? 'Cancel' : 'Stop sending'}</button>` : ''}
      </div></div>
    ${c.status === 'draft' ? `<div class="card"><b>${c.preview.recipients} customer${c.preview.recipients === 1 ? '' : 's'}</b> would get this now.
        ${c.preview.no_consent} in the segment have not agreed to marketing and will not be messaged.</div>`
      : `<div class="kpis">${tile('Recipients', st.recipients)}${tile('Delivered', st.delivered, `${st.delivery_rate_pct ?? 0}%`)}
        ${tile('Failed or bounced', st.failed)}${tile('Skipped', st.skipped, 'opted out or erased before sending')}
        ${tile('Unsubscribed', st.unsubscribed)}${tile('Came back in 14 days', st.returned, `${st.return_rate_pct ?? 0}% · ${money(st.revenue_cents)}`)}</div>`}
    <div class="card"><h2>Message</h2>${c.example.subject ? `<p><b>${esc(c.example.subject)}</b></p>` : ''}
      <pre class="message-preview">${esc(c.example.text)}</pre>
      <p class="muted small">Example for a customer called Ama Mensah with 120 points.${c.sms_parts ? ` Sent as ${c.sms_parts} SMS per customer.` : ''}</p></div>
    ${c.messages.length ? `<h2>Messages</h2><div class="table-wrap"><table><thead><tr><th>Customer</th><th>To</th><th>Status</th><th>Sent</th><th></th></tr></thead>
      <tbody>${c.messages.map((m) => `<tr><td>${esc(m.name || 'Deleted customer')}</td><td>${esc(m.address)}</td>
        <td><span class="badge ${MSG[m.status][1]}">${MSG[m.status][0]}</span>${m.error ? ` <span class="muted small">${esc(m.error)}</span>` : ''}</td>
        <td class="nowrap">${fmtDateTime(m.sent_at)}</td><td>${m.unsubscribed_at ? '<span class="badge">Unsubscribed</span>' : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
  const on = (sel, fn) => root.querySelector(sel)?.addEventListener('click', fn);
  on('[data-edit]', () => editor(root, c));
  on('[data-del]', async () => {
    if (!(await confirmDialog('Delete campaign', `Delete the draft "${c.name}"?`, { confirmText: 'Delete', danger: true }))) return;
    try { await api(`/campaigns/${id}`, { method: 'DELETE' }); location.hash = '#/campaigns'; } catch (err) { errorToast(err); }
  });
  on('[data-send]', () => modal({
    title: 'Send campaign',
    body: `<form data-f class="stack"><p>Send this ${c.channel === 'sms' ? 'SMS' : 'email'} to ${c.preview.recipients} customers. This cannot be undone.
        Anyone who opts out before their message goes is skipped.</p>
      <label class="radio"><input type="radio" name="when" value="now" checked> Now</label>
      <label class="radio"><input type="radio" name="when" value="later"> At <input type="datetime-local" name="at" aria-label="Send at"></label>
      <p class="error" data-err></p></form>`,
    foot: '<button class="btn" data-close>Back</button><button class="btn primary" data-go>Send</button>',
    onOpen: (el, close) => el.querySelector('[data-go]').addEventListener('click', async () => {
      const f = el.querySelector('[data-f]');
      const later = f.when.value === 'later';
      if (later && !f.at.value) { el.querySelector('[data-err]').textContent = 'Choose when to send it'; return; }
      try {
        const r = await api(`/campaigns/${id}/send`, { method: 'POST', body: later ? { send_at: new Date(f.at.value).toISOString() } : {} });
        close();
        toast(r.status === 'scheduled' ? `Scheduled for ${r.recipients} customers` : `Sending to ${r.recipients} customers`, 'ok');
        setTimeout(() => detail(root, id), later ? 0 : 1500);
      } catch (err) {
        el.querySelector('[data-err]').textContent = err.message;
      }
    }),
  }));
  on('[data-stop]', async () => {
    try { await api(`/campaigns/${id}/cancel`, { method: 'POST' }); detail(root, id); } catch (err) { errorToast(err); }
  });
}
