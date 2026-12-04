// Staff and roles (US-201, US-202, US-204).
import { api } from '../api.js';
import { state } from '../state.js';
import { esc, modal, toast, formValues, statusBadge, fmtDate, confirmDialog, errorToast } from '../ui.js';

const ROLES = {
  owner: 'Everything, including billing and settings',
  manager: 'Sell, refund, approve, products, reports, staff',
  cashier: 'Sell and run shifts; needs approval for refunds and big discounts',
  accountant: 'Sales, reports and audit log (read only)',
  readonly: 'Reports only',
};

export async function render(root) {
  const staff = await api('/staff');
  const roleOptions = (current) => Object.keys(ROLES)
    .filter((r) => r !== 'owner' || state.me.user.role === 'owner')
    .map((r) => `<option value="${r}" ${r === current ? 'selected' : ''}>${r}</option>`).join('');

  root.innerHTML = `
    <div class="row between"><h1>Staff</h1><button class="btn primary" data-add>Add staff member</button></div>
    <div class="table-wrap"><table>
      <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Till PIN</th><th>Two-factor</th><th class="num">Signed in on</th><th>Since</th><th>Status</th></tr></thead>
      <tbody>${staff.map((s) => `<tr class="clickable" data-id="${s.id}">
        <td><b>${esc(s.full_name)}</b>${s.id === state.me.user.member_id ? ' <span class="muted small">(you)</span>' : ''}</td>
        <td>${esc(s.email)}</td><td>${statusBadge(s.role, s.role === 'owner' ? 'brand' : '')}</td>
        <td>${s.has_pin ? 'set' : '<span class="muted">none</span>'}</td>
        <td>${s.mfa_enabled ? statusBadge('on', 'ok') : ['owner', 'manager'].includes(s.role) && state.me.tenant.require_mfa
          ? statusBadge('required', 'warn') : '<span class="muted">off</span>'}</td>
        <td class="num">${s.active_sessions ? `${s.active_sessions} device${s.active_sessions === 1 ? '' : 's'}` : '<span class="muted">—</span>'}</td>
        <td>${esc(fmtDate(s.created_at))}</td>
        <td>${s.active ? statusBadge('active', 'ok') : statusBadge('deactivated', 'danger')}</td></tr>`).join('')}</tbody></table></div>
    <div class="card" style="margin-top:1rem"><h2>What each role can do</h2>
      <table><tbody>${Object.entries(ROLES).map(([r, d]) => `<tr><td><b>${r}</b></td><td>${esc(d)}</td></tr>`).join('')}</tbody></table></div>`;

  root.querySelector('[data-add]').addEventListener('click', () => {
    modal({
      title: 'Add staff member',
      body: `<form class="stack" data-f><div class="form-grid">
        <label class="field"><span>Full name</span><input type="text" name="full_name" required></label>
        <label class="field"><span>Email</span><input type="email" name="email" required></label>
        <label class="field"><span>Role</span><select name="role">${roleOptions('cashier')}</select></label>
        <label class="field"><span>Till PIN (4-6 digits)</span><input type="password" name="pin" inputmode="numeric" pattern="\\d{4,6}" autocomplete="off"></label>
        </div><p class="error-text" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Add</button>',
      onOpen: (el, close) => el.querySelector('[data-ok]').addEventListener('click', async () => {
        const f = el.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        try {
          const r = await api('/staff', { method: 'POST', body: formValues(f) });
          close();
          if (r.temp_password) {
            modal({
              title: 'Staff member added',
              body: `<p>Give these sign-in details to ${esc(r.email)}. The password is shown only once.</p>
                <div class="card"><b>Email:</b> ${esc(r.email)}<br><b>Temporary password:</b> <code>${esc(r.temp_password)}</code></div>`,
              foot: '<button class="btn primary" data-close>Done</button>',
            });
          } else {
            toast(`${r.email} already had an account and can now sign in to this business`, 'ok');
          }
          render(root);
        } catch (err) { el.querySelector('[data-err]').textContent = err.message; }
      }),
    });
  });

  root.querySelector('tbody').addEventListener('click', (e) => {
    const row = e.target.closest('[data-id]');
    if (!row) return;
    const s = staff.find((x) => x.id === row.dataset.id);
    modal({
      title: s.full_name,
      body: `<form class="stack" data-f>
        <label class="field"><span>Role</span><select name="role" ${s.role === 'owner' && state.me.user.role !== 'owner' ? 'disabled' : ''}>${roleOptions(s.role)}</select></label>
        <label class="field"><span>New till PIN (leave blank to keep)</span><input type="password" name="pin" inputmode="numeric" pattern="\\d{4,6}" autocomplete="off"></label>
        <label class="checkbox"><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> Active (can sign in)</label>
        <p class="muted small">Signed in on ${s.active_sessions} device${s.active_sessions === 1 ? '' : 's'} · two-factor sign-in ${s.mfa_enabled ? 'on' : 'off'}</p>
        <p class="error-text" data-err></p></form>`,
      foot: `${s.active_sessions && s.id !== state.me.user.member_id ? '<button class="btn danger" data-revoke>Sign out of all devices</button>' : ''}
        <button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Save</button>`,
      onOpen: (el, close) => {
        el.querySelector('[data-revoke]')?.addEventListener('click', async () => {
          if (!(await confirmDialog(`Sign ${s.full_name} out?`, 'They will need to sign in again (or use their PIN) on every device.', { confirmText: 'Sign out', danger: true }))) return;
          try {
            const r = await api(`/staff/${s.id}/revoke-sessions`, { method: 'POST' });
            close();
            toast(`Signed out of ${r.revoked} session${r.revoked === 1 ? '' : 's'}`, 'ok');
            render(root);
          } catch (err) { errorToast(err); }
        });
        el.querySelector('[data-ok]').addEventListener('click', async () => {
        const f = el.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        const v = formValues(f);
        try {
          await api(`/staff/${s.id}`, { method: 'PUT', body: { role: v.role || s.role, active: v.active, pin: v.pin || undefined } });
          close();
          toast('Saved', 'ok');
          render(root);
        } catch (err) { el.querySelector('[data-err]').textContent = err.message; }
      });
      },
    });
  });
}
