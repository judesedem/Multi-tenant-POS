// US-1304: feature flags for gradual roll-out. A flag is on for a business by
// its own override, else by its plan, else by the flag's default.
import { api } from '../api.js';
import { esc, fmtDateTime, modal, toast, errorToast, statusBadge, confirmDialog } from '../ui.js';

export async function render(root) {
  root.innerHTML = `
    <div class="row between"><h1>Feature flags</h1><button class="btn primary" data-new>New flag</button></div>
    <p class="muted small" style="max-width:760px">A feature is on for a business if it has an override saying so; otherwise if its plan is ticked;
      otherwise if the flag is on by default. Changes reach every server within a few seconds; nothing needs deploying.</p>
    <div data-list><div class="empty">Loading…</div></div>`;
  const list = root.querySelector('[data-list]');

  const draw = async () => {
    const d = await api('/platform/flags');
    list.innerHTML = d.flags.map((f) => `<div class="card" style="margin-bottom:1rem" data-flag="${esc(f.key)}">
      <div class="row between"><div><h2><code>${esc(f.key)}</code></h2><p class="muted small">${esc(f.description)}</p></div>
        <div class="row">${statusBadge(`On for ${f.enabled_for} of ${d.total_tenants}`, f.enabled_for ? 'ok' : '')}
          <button class="btn sm danger" data-delete>Delete</button></div></div>
      <div class="row" style="gap:1.5rem;align-items:flex-start;flex-wrap:wrap">
        <label class="checkbox"><input type="checkbox" data-default ${f.default_enabled ? 'checked' : ''}> On by default</label>
        <div><span class="small muted">On for plans:</span>
          ${d.plans.map((p) => `<label class="checkbox"><input type="checkbox" data-plan="${esc(p.code)}" ${f.plan_codes.includes(p.code) ? 'checked' : ''}> ${esc(p.name)}</label>`).join('')}</div>
      </div>
      <h3 class="small" style="margin-top:.75rem">Business overrides</h3>
      ${f.overrides.length ? `<table><tbody>${f.overrides.map((o) => `<tr>
        <td>${esc(o.tenant_name)} <span class="muted small">${esc(o.slug)}</span></td>
        <td>${o.enabled ? statusBadge('On', 'ok') : statusBadge('Off', 'danger')}</td>
        <td class="small muted">${esc(o.note)} · ${esc(o.set_by)}, ${esc(fmtDateTime(o.set_at))}</td>
        <td><button class="btn sm" data-clear="${o.tenant_id}">Remove</button></td></tr>`).join('')}</tbody></table>`
        : '<p class="muted small">None.</p>'}
      <form class="row" data-override style="margin-top:.5rem;align-items:flex-end">
        <label class="field"><span>Business</span><select name="tenant">${d.tenants.map((t) => `<option value="${t.id}">${esc(t.name)} (${esc(t.plan_code)})</option>`).join('')}</select></label>
        <label class="field"><span>Set to</span><select name="enabled"><option value="true">On</option><option value="false">Off</option></select></label>
        <label class="field grow"><span>Note</span><input name="note" maxlength="200" placeholder="e.g. pilot customer"></label>
        <button class="btn">Add override</button></form>
      <p class="muted small">Last changed by ${esc(f.updated_by || 'setup')}, ${esc(fmtDateTime(f.updated_at))}</p></div>`).join('')
      || '<div class="empty">No flags.</div>';

    list.querySelectorAll('[data-flag]').forEach((card) => {
      const key = card.dataset.flag;
      const save = async () => {
        try {
          await api(`/platform/flags/${key}`, { method: 'PUT', body: { default_enabled: card.querySelector('[data-default]').checked,
            plan_codes: [...card.querySelectorAll('[data-plan]:checked')].map((x) => x.dataset.plan) } });
          toast(`${key} saved`, 'ok');
          draw().catch(errorToast);
        } catch (err) { errorToast(err); }
      };
      card.querySelectorAll('[data-default], [data-plan]').forEach((x) => x.addEventListener('change', save));
      card.querySelector('[data-override]').addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target;
        try {
          await api(`/platform/flags/${key}/tenants/${f.tenant.value}`, { method: 'PUT', body: { enabled: f.enabled.value === 'true', note: f.note.value } });
          toast('Override saved', 'ok');
          draw().catch(errorToast);
        } catch (err) { errorToast(err); }
      });
      card.querySelectorAll('[data-clear]').forEach((b) => b.addEventListener('click', async () => {
        try { await api(`/platform/flags/${key}/tenants/${b.dataset.clear}`, { method: 'DELETE' }); draw().catch(errorToast); } catch (err) { errorToast(err); }
      }));
      card.querySelector('[data-delete]').addEventListener('click', async () => {
        if (!(await confirmDialog(`Delete ${key}?`, 'Code that checks this flag will treat it as off.', { danger: true, confirmText: 'Delete' }))) return;
        try { await api(`/platform/flags/${key}`, { method: 'DELETE' }); draw().catch(errorToast); } catch (err) { errorToast(err); }
      });
    });
  };

  root.querySelector('[data-new]').addEventListener('click', () => modal({
    title: 'New feature flag',
    body: `<form class="stack" data-f>
      <label class="field"><span>Key (used in code)</span><input name="key" required pattern="[a-z][a-z0-9_]{1,40}" placeholder="e.g. new_receipt_layout"></label>
      <label class="field"><span>What it controls</span><input name="description" maxlength="300"></label>
      <p class="muted small">New flags start off for everyone. Turn them on for a few businesses first, then by plan, then by default.</p>
      <p class="error-text" data-err></p></form>`,
    foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Create</button>',
    onOpen: (m, close) => m.querySelector('[data-ok]').addEventListener('click', async () => {
      const f = m.querySelector('[data-f]');
      if (!f.reportValidity()) return;
      try { await api('/platform/flags', { method: 'POST', body: { key: f.key.value, description: f.description.value } }); close(); draw().catch(errorToast); }
      catch (err) { m.querySelector('[data-err]').textContent = err.message; }
    }),
  }));
  await draw();
}
