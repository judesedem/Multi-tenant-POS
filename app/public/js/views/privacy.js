// US-1205: customers' requests for a copy of their personal data, or for its
// deletion. Each has 30 days; deletion anonymises the customer everywhere.
import { api, download } from '../api.js';
import { esc, fmtDate, fmtDateTime, modal, toast, errorToast, statusBadge, confirmDialog } from '../ui.js';

const KIND = { access: 'Copy of data', deletion: 'Deletion' };
const CHANNEL = { in_store: 'In store', email: 'Email', phone: 'Phone', letter: 'Letter', other: 'Other' };
const OUTCOME = {
  points_forfeited: 'points removed', receipt_emails_removed: 'receipt emails removed', mobile_money_numbers_masked: 'phone numbers masked',
  audit_entries_redacted: 'log entries redacted', webhook_payloads_redacted: 'integration messages redacted', held_baskets_removed: 'parked baskets removed',
  earlier_exports_deleted: 'earlier copies deleted', purchases: 'purchases', points_entries: 'points entries', consent_entries: 'consent entries',
  mobile_money_payments: 'mobile money payments',
};

export async function render(root, [action, customerId] = []) {
  root.innerHTML = `
    <p><a href="#/customers">← Customers</a></p>
    <div class="row between"><h1>Privacy requests</h1><button class="btn primary" data-new>Log a request</button></div>
    <p class="muted small" style="max-width:760px">When a customer asks for a copy of the personal data you hold about them, or for it to be deleted,
      log it here the day you receive it. You have 30 days to complete it. Check the person is who they say they are first.
      Deleting a customer removes their name and contact details everywhere; their past sales stay in your books without their name.</p>
    <div data-list><div class="empty">Loading…</div></div>`;
  const list = root.querySelector('[data-list]');

  const draw = async () => {
    const rows = await api('/data-requests');
    const now = Date.now();
    list.innerHTML = rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Received</th><th>Request</th><th>Person</th><th>Customer record</th><th>Due</th><th>Status</th><th></th></tr></thead>
      <tbody>${rows.map((r) => {
        const days = Math.ceil((new Date(r.due_at) - now) / 86_400_000);
        const due = r.status !== 'open' ? `<span class="muted">${fmtDate(r.due_at)}</span>`
          : days < 0 ? `<b class="text-danger">${-days} day${days === -1 ? '' : 's'} overdue</b>`
            : `<span class="${days <= 7 ? 'text-warn' : ''}">${fmtDate(r.due_at)} (${days} day${days === 1 ? '' : 's'})</span>`;
        return `<tr>
          <td class="nowrap">${fmtDate(r.received_at)}<div class="muted small">${esc(CHANNEL[r.channel])}</div></td>
          <td>${esc(KIND[r.kind])}</td>
          <td>${esc(r.subject_name)}<div class="muted small">${esc(r.subject_contact)}</div></td>
          <td>${r.customer_id ? (r.anonymised_at ? '<span class="muted">Erased</span>' : `<a href="#/customers/${r.customer_id}">${esc(r.customer_name)}</a>`)
            : '<span class="muted">Not linked</span>'}</td>
          <td class="nowrap">${due}</td>
          <td>${r.status === 'open' ? statusBadge(r.identity_verified ? 'Identity checked' : 'Open', r.identity_verified ? 'brand' : 'warn')
            : r.status === 'completed' ? statusBadge('Completed', 'ok') : statusBadge('Rejected', '')}
            ${r.status !== 'open' ? `<div class="muted small">${fmtDate(r.completed_at)}${r.completed_by_name ? ` · ${esc(r.completed_by_name)}` : ''}</div>` : ''}
            ${r.status === 'completed' ? `<div class="muted small">${outcome(r.outcome)}</div>` : ''}
            ${r.status === 'rejected' ? `<div class="muted small">${esc(r.outcome.reason || '')}</div>` : ''}</td>
          <td class="nowrap">${r.status === 'open' ? `<button class="btn sm primary" data-open="${r.id}">Handle</button>`
            : r.has_export ? `<button class="btn sm" data-export="${r.id}">Download copy</button>` : ''}</td></tr>`;
      }).join('')}</tbody></table></div>` : '<div class="card empty">No requests yet.</div>';
    list.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => handle(rows.find((r) => r.id === b.dataset.open))));
    list.querySelectorAll('[data-export]').forEach((b) => b.addEventListener('click', () =>
      download(`/data-requests/${b.dataset.export}/export`, `personal-data-${b.dataset.export.slice(0, 8)}.json`).catch(errorToast)));
  };

  // Logging a new request, optionally for a known customer.
  const create = async (preset = null) => {
    let customer = preset ? await api(`/customers/${preset}`).catch(() => null) : null;
    modal({
      title: 'Log a privacy request',
      body: `<form class="stack" data-f>
        <fieldset class="row"><legend class="small">What are they asking for?</legend>
          <label class="checkbox"><input type="radio" name="kind" value="access" checked> A copy of their data</label>
          <label class="checkbox"><input type="radio" name="kind" value="deletion"> Deletion of their data</label></fieldset>
        <div class="field"><span>Customer record</span>
          <div data-picked>${customer ? `<b>${esc(customer.name)}</b> <span class="muted small">${esc(customer.phone || customer.email)}</span>` : '<span class="muted">None chosen</span>'}</div>
          <input type="search" placeholder="Find by name, phone or email" data-search aria-label="Find customer"><div data-results class="stack"></div></div>
        <label class="field"><span>Name of the person asking</span><input name="subject_name" maxlength="120" value="${esc(customer?.name || '')}"></label>
        <label class="field"><span>How to reach them</span><input name="subject_contact" maxlength="200" value="${esc(customer?.email || customer?.phone || '')}"></label>
        <label class="field"><span>Received by</span><select name="channel">${Object.entries(CHANNEL).map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></label>
        <label class="checkbox"><input type="checkbox" name="verified"> I have checked their identity (e.g. ID shown, or a code sent to the phone on file)</label>
        <label class="field"><span>Note</span><textarea name="note" rows="2" maxlength="1000"></textarea></label>
        <p class="error-text" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Log request</button>',
      onOpen: (m, close) => {
        const search = m.querySelector('[data-search]');
        let t;
        search.addEventListener('input', () => {
          clearTimeout(t);
          t = setTimeout(async () => {
            const q = search.value.trim();
            const found = q.length >= 2 ? await api(`/customers?q=${encodeURIComponent(q)}`).catch(() => []) : [];
            m.querySelector('[data-results]').innerHTML = found.map((c) => `<button type="button" class="btn sm" data-pick="${c.id}">
              ${esc(c.name)} <span class="muted small">${esc(c.phone || c.email)}</span></button>`).join('');
            m.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', () => {
              customer = found.find((c) => c.id === b.dataset.pick);
              m.querySelector('[data-picked]').innerHTML = `<b>${esc(customer.name)}</b> <span class="muted small">${esc(customer.phone || customer.email)}</span>`;
              const f = m.querySelector('[data-f]');
              if (!f.subject_name.value) f.subject_name.value = customer.name;
              if (!f.subject_contact.value) f.subject_contact.value = customer.email || customer.phone;
              m.querySelector('[data-results]').innerHTML = '';
              search.value = '';
            }));
          }, 250);
        });
        m.querySelector('[data-ok]').addEventListener('click', async () => {
          const f = m.querySelector('[data-f]');
          try {
            await api('/data-requests', { method: 'POST', body: { kind: f.kind.value, customer_id: customer?.id || null,
              subject_name: f.subject_name.value, subject_contact: f.subject_contact.value, channel: f.channel.value,
              identity_verified: f.verified.checked, note: f.note.value } });
            close();
            toast('Request logged. It is due in 30 days.', 'ok');
            location.hash = '#/privacy';
            draw().catch(errorToast);
          } catch (err) { m.querySelector('[data-err]').textContent = err.message; }
        });
      },
    });
  };

  // Working on an open request: verify identity, then complete or reject.
  const handle = (r) => modal({
    title: `${KIND[r.kind]} request from ${r.subject_name}`,
    body: `<div class="stack">
      <p class="small">Received ${fmtDateTime(r.received_at)} by ${esc(CHANNEL[r.channel].toLowerCase())}. Due ${fmtDate(r.due_at)}.
        ${r.note ? `<br><span class="muted">${esc(r.note)}</span>` : ''}</p>
      <p>Customer record: ${r.customer_id ? `<b>${esc(r.customer_name)}</b> <span class="muted small">${esc(r.customer_phone || '')} ${esc(r.customer_email || '')}</span>`
        : '<span class="text-warn">not linked. Log a new request from the customer\'s page, or reject this one if you hold nothing about them.</span>'}</p>
      <label class="checkbox"><input type="checkbox" data-verified ${r.identity_verified ? 'checked' : ''}> Identity checked</label>
      ${r.kind === 'deletion' ? `<div class="banner warn" style="border-radius:var(--radius)">Completing this <b>permanently</b> removes the customer's name, phone, email,
        notes and points, masks their mobile money numbers and redacts them from the activity log and integration messages.
        Their sales stay in your records without their name. This cannot be undone.</div>`
        : '<p class="small muted">Completing this prepares a file with everything held about them, to download and send to the customer.</p>'}
      <p class="error-text" data-err></p></div>`,
    foot: `<button class="btn" data-reject>Reject…</button><button class="btn" data-close>Close</button>
      <button class="btn ${r.kind === 'deletion' ? 'danger' : 'primary'}" data-complete>${r.kind === 'deletion' ? 'Erase their data' : 'Prepare copy'}</button>`,
    onOpen: (m, close) => {
      m.querySelector('[data-verified]').addEventListener('change', async (e) => {
        try { await api(`/data-requests/${r.id}`, { method: 'PUT', body: { identity_verified: e.target.checked } }); r.identity_verified = e.target.checked; }
        catch (err) { errorToast(err); }
      });
      m.querySelector('[data-complete]').addEventListener('click', async () => {
        if (r.kind === 'deletion' && !(await confirmDialog('Erase this customer\'s personal data?', 'This cannot be undone.', { confirmText: 'Erase', danger: true }))) return;
        try {
          const done = await api(`/data-requests/${r.id}/complete`, { method: 'POST' });
          close();
          toast(r.kind === 'deletion' ? 'Customer data erased' : 'Copy ready to download', 'ok');
          if (done.has_export) download(`/data-requests/${r.id}/export`, `personal-data-${r.id.slice(0, 8)}.json`).catch(errorToast);
          draw().catch(errorToast);
        } catch (err) { m.querySelector('[data-err]').textContent = err.message; }
      });
      m.querySelector('[data-reject]').addEventListener('click', async () => {
        const reason = prompt('Why is the request being rejected? (e.g. identity could not be confirmed, no data held)');
        if (!reason) return;
        try { await api(`/data-requests/${r.id}/reject`, { method: 'POST', body: { reason } }); close(); toast('Request rejected', 'ok'); draw().catch(errorToast); }
        catch (err) { m.querySelector('[data-err]').textContent = err.message; }
      });
    },
  }).done.then(() => draw().catch(errorToast));

  root.querySelector('[data-new]').addEventListener('click', () => create());
  await draw();
  if (action === 'new') create(customerId || null);
}

function outcome(o) {
  return Object.entries(o || {}).filter(([k, v]) => OUTCOME[k] && v).map(([k, v]) => `${v === true ? '' : `${v} `}${OUTCOME[k]}`).join(', ');
}
