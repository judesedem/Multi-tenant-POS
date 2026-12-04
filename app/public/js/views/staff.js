// Staff and roles (US-201, US-202, US-204).
import { api } from '../api.js';
import { state } from '../state.js';
import { esc, modal, toast, formValues, statusBadge, fmtDate, confirmDialog, errorToast } from '../ui.js';

const ROLES = {
  owner: 'Everything, including billing and settings',
  manager: 'Sell, refund, approve, products, stock, reports, staff',
  cashier: 'Sell and run shifts; needs approval for refunds and big discounts',
  accountant: 'Sales, reports and audit log (read only)',
  readonly: 'Reports only',
};

// Permissions grouped the way an owner thinks about them.
const GROUPS = [
  ['Till', ['pos.sell', 'shift.operate', 'sales.view', 'sales.refund', 'approve']],
  ['Catalogue and stock', ['products.manage', 'inventory.manage']],
  ['Back office', ['reports.view', 'audit.view', 'staff.manage', 'settings.manage', 'billing.manage']],
];

export async function render(root) {
  const [staff, roles] = await Promise.all([api('/staff'), api('/roles')]);
  // US-1401: store access.
  const multiStore = state.me.stores.length > 1 || Boolean(state.me.user.store_ids);
  const storesText = (s) => (s.role === 'owner' || !s.store_ids ? '<span class="muted">All</span>'
    : esc(s.store_ids.map((id) => state.me.stores.find((x) => x.id === id)?.name || 'another store').join(', ')));
  const isOwner = state.me.user.role === 'owner';
  const mine = new Set(state.me.permissions);
  // A manager can only hand out roles within their own permissions (the server checks too).
  const grantable = (perms) => isOwner || perms.every((p) => mine.has(p));
  const roleOptions = (current) => [
    ...roles.builtin.filter((r) => (r.name !== 'owner' || isOwner) && (grantable(r.permissions) || r.name === current))
      .map((r) => `<option value="${r.name}" ${r.name === current ? 'selected' : ''}>${esc(r.name)}</option>`),
    ...(roles.custom.length ? [`<optgroup label="Custom roles">${roles.custom
      .filter((r) => grantable(r.permissions) || `custom:${r.id}` === current)
      .map((r) => `<option value="custom:${r.id}" ${`custom:${r.id}` === current ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</optgroup>`] : []),
  ].join('');
  const roleBody = (value) => (value.startsWith('custom:') ? { role_id: value.slice(7) } : { role: value });
  const current = (s) => (s.role === 'custom' ? `custom:${s.role_id}` : s.role);
  const permsOf = (s) => (s.role === 'custom' ? roles.custom.find((r) => r.id === s.role_id)?.permissions
    : roles.builtin.find((r) => r.name === s.role)?.permissions) || [];
  // Matches the server's rule for "require two-factor sign-in".
  const needsMfa = (s) => permsOf(s).some((p) => ['staff.manage', 'settings.manage', 'billing.manage', 'approve'].includes(p));

  root.innerHTML = `
    <div class="row between"><h1>Staff</h1><button class="btn primary" data-add>Add staff member</button></div>
    <div class="table-wrap"><table>
      <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Stores</th><th>Till PIN</th><th>Two-factor</th><th class="num">Signed in on</th><th>Since</th><th>Status</th></tr></thead>
      <tbody>${staff.map((s) => `<tr class="clickable" data-id="${s.id}">
        <td><b>${esc(s.full_name)}</b>${s.id === state.me.user.member_id ? ' <span class="muted small">(you)</span>' : ''}</td>
        <td>${esc(s.email)}</td><td>${statusBadge(s.role_name, s.role === 'owner' ? 'brand' : s.role === 'custom' ? 'warn' : '')}</td>
        <td class="small">${storesText(s)}</td>
        <td>${s.has_pin ? 'set' : '<span class="muted">none</span>'}</td>
        <td>${s.mfa_enabled ? statusBadge('on', 'ok') : needsMfa(s) && state.me.tenant.require_mfa
          ? statusBadge('required', 'warn') : '<span class="muted">off</span>'}</td>
        <td class="num">${s.active_sessions ? `${s.active_sessions} device${s.active_sessions === 1 ? '' : 's'}` : '<span class="muted">—</span>'}</td>
        <td>${esc(fmtDate(s.created_at))}</td>
        <td>${s.active ? statusBadge('active', 'ok') : statusBadge('deactivated', 'danger')}</td></tr>`).join('')}</tbody></table></div>
    <div class="card" style="margin-top:1rem">
      <div class="row between"><h2>Roles</h2>${isOwner ? '<button class="btn sm" data-new-role>New custom role</button>' : ''}</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Role</th><th>What it can do</th><th class="num">Discount without approval</th><th class="num">People</th></tr></thead>
        <tbody>
          ${roles.builtin.map((r) => `<tr><td><b>${esc(r.name)}</b> <span class="muted small">built-in</span></td><td>${esc(ROLES[r.name])}</td>
            <td class="num">${r.discount_limit_pct}%</td><td class="num">${staff.filter((x) => x.role === r.name && x.active).length}</td></tr>`).join('')}
          ${roles.custom.map((r) => `<tr class="${isOwner ? 'clickable' : ''}" data-role="${r.id}"><td><b>${esc(r.name)}</b>
            ${r.description ? `<div class="muted small">${esc(r.description)}</div>` : ''}</td>
            <td class="small">${r.permissions.map((p) => esc(roles.permissions[p] || p)).join(' · ')}</td>
            <td class="num">${r.discount_limit_pct}%</td><td class="num">${r.members}</td></tr>`).join('')}
        </tbody></table></div>
      ${isOwner ? '<p class="muted small">Custom roles combine exactly the permissions you choose. Changes apply to everyone with the role straight away.</p>' : ''}
    </div>`;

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
          const v = formValues(f);
          const r = await api('/staff', { method: 'POST', body: { ...v, role: undefined, ...roleBody(v.role) } });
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
        <label class="field"><span>Role</span><select name="role" ${s.role === 'owner' && !isOwner ? 'disabled' : ''}>${roleOptions(current(s))}</select></label>
        <label class="field"><span>New till PIN (leave blank to keep)</span><input type="password" name="pin" inputmode="numeric" pattern="\\d{4,6}" autocomplete="off"></label>
        <label class="checkbox"><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> Active (can sign in)</label>
        ${multiStore && s.role !== 'owner' ? `<fieldset class="field" data-stores><legend>Stores they can see</legend>
          ${state.me.user.store_ids ? '' : `<label class="radio"><input type="radio" name="scope" value="all" ${s.store_ids ? '' : 'checked'}> All stores, including new ones</label>`}
          <label class="radio"><input type="radio" name="scope" value="some" ${s.store_ids || state.me.user.store_ids ? 'checked' : ''}> Only these:</label>
          <div class="row" style="flex-wrap:wrap;padding-left:1.5rem">${state.me.stores.map((st) => `<label class="checkbox"><input type="checkbox" name="store" value="${st.id}"
            ${s.store_ids?.includes(st.id) ? 'checked' : ''}> ${esc(st.name)}</label>`).join('')}</div>
          <p class="muted small">Sales, reports, stock and tills of other stores are hidden from them.</p></fieldset>` : ''}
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
          const scope = f.querySelector('[name=scope]:checked')?.value;
          const storeIds = scope === 'all' ? null : scope === 'some' ? [...f.querySelectorAll('[name=store]:checked')].map((x) => x.value) : undefined;
          if (scope === 'some' && !storeIds.length) throw new Error('Choose at least one store');
          await api(`/staff/${s.id}`, { method: 'PUT', body: { ...roleBody(v.role || current(s)), active: v.active, pin: v.pin || undefined, store_ids: storeIds } });
          close();
          toast('Saved', 'ok');
          render(root);
        } catch (err) { el.querySelector('[data-err]').textContent = err.message; }
      });
      },
    });
  });

  // ---------------------------------------------------------------- custom role editor (US-203)
  function roleEditor(role = null) {
    const chosen = new Set(role?.permissions || []);
    modal({
      title: role ? `Edit role: ${role.name}` : 'New custom role',
      wide: true,
      body: `<form class="stack" data-f>
        <div class="form-grid">
          <label class="field"><span>Name</span><input type="text" name="name" required maxlength="40" value="${esc(role?.name)}" placeholder="e.g. Supervisor"></label>
          ${role ? '' : `<label class="field"><span>Start from</span><select data-template><option value="">Nothing</option>
            ${roles.builtin.filter((r) => r.name !== 'owner').map((r) => `<option value="${r.name}">${esc(r.name)}</option>`).join('')}</select></label>`}
        </div>
        <label class="field"><span>Description</span><input type="text" name="description" maxlength="200" value="${esc(role?.description)}"></label>
        <div class="grid-2" data-perms></div>
        <label class="field"><span>Largest discount without a manager's approval (%)</span>
          <input type="number" name="discount_limit_pct" min="0" max="100" step="1" value="${role?.discount_limit_pct ?? 0}" style="max-width:8rem"></label>
        ${role?.members ? `<p class="muted small">${role.members} staff member${role.members === 1 ? ' has' : 's have'} this role; changes apply to them immediately.</p>` : ''}
        <p class="error-text" data-err></p></form>`,
      foot: `${role ? '<button class="btn danger" data-delete>Delete role</button>' : ''}
        <button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save role</button>`,
      onOpen: (el, close) => {
        const drawPerms = () => {
          el.querySelector('[data-perms]').innerHTML = GROUPS.map(([title, perms]) => `<fieldset class="fieldset stack"><legend>${title}</legend>
            ${perms.map((p) => `<label class="checkbox"><input type="checkbox" value="${p}" ${chosen.has(p) ? 'checked' : ''}> ${esc(roles.permissions[p])}</label>`).join('')}
          </fieldset>`).join('');
        };
        drawPerms();
        el.querySelector('[data-perms]').addEventListener('change', (e) => {
          if (e.target.checked) chosen.add(e.target.value); else chosen.delete(e.target.value);
        });
        el.querySelector('[data-template]')?.addEventListener('change', (e) => {
          const t = roles.builtin.find((r) => r.name === e.target.value);
          chosen.clear();
          for (const p of t?.permissions || []) chosen.add(p);
          el.querySelector('[name=discount_limit_pct]').value = t?.discount_limit_pct ?? 0;
          drawPerms();
        });
        el.querySelector('[data-save]').addEventListener('click', async () => {
          const f = el.querySelector('[data-f]');
          if (!f.reportValidity()) return;
          const v = formValues(f);
          const body = { name: v.name, description: v.description, discount_limit_pct: v.discount_limit_pct, permissions: [...chosen] };
          try {
            if (role) await api(`/roles/${role.id}`, { method: 'PUT', body });
            else await api('/roles', { method: 'POST', body });
            close();
            toast('Role saved', 'ok');
            render(root);
          } catch (err) { el.querySelector('[data-err]').textContent = err.message; }
        });
        el.querySelector('[data-delete]')?.addEventListener('click', async () => {
          if (!(await confirmDialog(`Delete ${role.name}?`, 'This cannot be undone.', { confirmText: 'Delete', danger: true }))) return;
          try {
            await api(`/roles/${role.id}`, { method: 'DELETE' });
            close();
            toast('Role deleted', 'ok');
            render(root);
          } catch (err) { el.querySelector('[data-err]').textContent = err.message; }
        });
      },
    });
  }
  root.querySelector('[data-new-role]')?.addEventListener('click', () => roleEditor());
  root.querySelectorAll('[data-role]').forEach((tr) => tr.addEventListener('click', () => {
    if (isOwner) roleEditor(roles.custom.find((r) => r.id === tr.dataset.role));
  }));
}
