// US-1403: Settings → Single sign-on. Connect an OpenID Connect identity
// provider, map its groups to roles, create staff on first sign-in and
// optionally require SSO for everyone on the company's domains.
import { api } from '../api.js';
import { esc, toast, errorToast, fmtDateTime, confirmDialog } from '../ui.js';
import { helpLink } from '../help.js';

const ROLE_NAMES = { manager: 'Manager', cashier: 'Cashier', accountant: 'Accountant', readonly: 'Read-only' };

export async function ssoTab(el) {
  const [d, roles] = await Promise.all([api('/sso/connection'), api('/roles')]);
  const c = d.connection || { email_domains: [], role_mappings: [], groups_claim: 'groups', jit_enabled: true, sync_roles: true };
  const custom = roles.custom || [];
  const roleOptions = (m = {}) => `${d.builtin_roles.map((r) => `<option value="${r}" ${m.role === r ? 'selected' : ''}>${ROLE_NAMES[r] || r}</option>`).join('')}
    ${custom.map((r) => `<option value="id:${r.id}" ${m.role_id === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}`;
  const mappingRow = (m = {}) => `<div class="row" data-map><input name="group" placeholder="Group at your identity provider" value="${esc(m.group || '')}" class="grow" aria-label="Group">
    <span>→</span><select name="role" aria-label="Role">${roleOptions(m)}</select><button type="button" class="btn ghost sm" data-unmap aria-label="Remove">✕</button></div>`;

  el.innerHTML = `
    <section class="card stack" style="max-width:860px">
      <div class="row between"><h2>Single sign-on ${c.enabled ? '<span class="badge ok">On</span>' : '<span class="badge">Off</span>'}</h2>${helpLink('sso', 'Setting up SSO')}</div>
      <p class="muted">Staff sign in with your identity provider (OpenID Connect: Microsoft Entra ID, Okta, Google Workspace, Auth0…).
        Give your provider this redirect URI:</p>
      <p><code data-redirect>${esc(d.redirect_uri)}</code> <button type="button" class="btn ghost sm" data-copy>Copy</button></p>
      ${c.last_error ? `<p class="text-danger small" role="alert">Last problem: ${esc(c.last_error)}</p>` : ''}
      ${c.last_login_at ? `<p class="muted small">Last SSO sign-in ${fmtDateTime(c.last_login_at)} · ${d.linked_staff} staff linked to your identity provider</p>` : ''}
      <form class="stack" data-f>
        <div class="grid-2">
          <label class="field">Issuer <input name="issuer" required placeholder="https://login.example.com" value="${esc(c.issuer || '')}"></label>
          <div class="field"><span>&nbsp;</span><button type="button" class="btn" data-discover>Discover endpoints</button></div>
          <label class="field">Client ID <input name="client_id" required value="${esc(c.client_id || '')}"></label>
          <label class="field">Client secret <input name="client_secret" type="password" autocomplete="off" placeholder="${c.has_secret ? 'Saved; leave empty to keep' : ''}"></label>
          <label class="field">Authorization endpoint <input name="authorization_endpoint" required value="${esc(c.authorization_endpoint || '')}"></label>
          <label class="field">Token endpoint <input name="token_endpoint" required value="${esc(c.token_endpoint || '')}"></label>
          <label class="field">Keys (JWKS) URI <input name="jwks_uri" required value="${esc(c.jwks_uri || '')}"></label>
          <label class="field">Email domains <input name="email_domains" required placeholder="mycompany.com" value="${esc(c.email_domains.join(', '))}"></label>
        </div>
        <h3>Roles from groups</h3>
        <p class="muted small">The first group a person is in decides their role. Owners are never changed by single sign-on.</p>
        <label class="field">Groups claim in the ID token <input name="groups_claim" value="${esc(c.groups_claim)}" style="max-width:240px"></label>
        <div class="stack" data-maps>${(c.role_mappings.length ? c.role_mappings : [{}]).map(mappingRow).join('')}</div>
        <button type="button" class="btn sm" data-addmap style="align-self:flex-start">Add a group</button>
        <label class="field">People in none of these groups
          <select name="default_role" style="max-width:320px"><option value="">Are refused</option>
            ${d.builtin_roles.map((r) => `<option value="${r}" ${c.default_role === r ? 'selected' : ''}>Get the ${ROLE_NAMES[r] || r} role</option>`).join('')}</select></label>
        <label class="checkbox"><input type="checkbox" name="jit_enabled" ${c.jit_enabled ? 'checked' : ''}> Create accounts on first sign-in</label>
        <label class="checkbox"><input type="checkbox" name="sync_roles" ${c.sync_roles ? 'checked' : ''}> Update roles from groups at every sign-in</label>
        <label class="checkbox"><input type="checkbox" name="enforce" ${c.enforce ? 'checked' : ''}> Require single sign-on for staff on these domains (owners keep their password)</label>
        <label class="checkbox"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}> Single sign-on is on</label>
        <p class="error-text" data-err></p>
        <div class="row"><button class="btn primary">Save</button>
          ${c.enabled ? '<button type="button" class="btn" data-test>Test sign-in</button>' : ''}
          ${d.connection ? '<button type="button" class="btn ghost danger" data-del>Remove</button>' : ''}</div>
      </form>
    </section>`;
  const f = el.querySelector('[data-f]');
  const err = el.querySelector('[data-err]');
  el.querySelector('[data-copy]').addEventListener('click', () => navigator.clipboard?.writeText(d.redirect_uri).then(() => toast('Copied')));
  el.querySelector('[data-addmap]').addEventListener('click', () => el.querySelector('[data-maps]').insertAdjacentHTML('beforeend', mappingRow()));
  el.querySelector('[data-maps]').addEventListener('click', (e) => { if (e.target.closest('[data-unmap]')) e.target.closest('[data-map]').remove(); });
  el.querySelector('[data-discover]').addEventListener('click', async () => {
    err.textContent = '';
    try {
      const r = await api('/sso/discover', { method: 'POST', body: { issuer: f.issuer.value } });
      for (const k of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri']) f[k].value = r[k];
      toast('Endpoints filled in from the provider', 'ok');
    } catch (e) { err.textContent = e.message; }
  });
  el.querySelector('[data-test]')?.addEventListener('click', async () => {
    const email = prompt('Sign in as (work email):');
    if (email) (await import('./sso.js')).startSso(email).catch(errorToast);
  });
  el.querySelector('[data-del]')?.addEventListener('click', async () => {
    if (!await confirmDialog('Remove single sign-on', 'Staff will need their TillCloud password again (they can reset it by email).', { confirmText: 'Remove', danger: true })) return;
    try { await api('/sso/connection', { method: 'DELETE' }); toast('Single sign-on removed'); ssoTab(el); } catch (e) { errorToast(e); }
  });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const mappings = [...el.querySelectorAll('[data-map]')].map((row) => {
      const group = row.querySelector('[name=group]').value.trim();
      const v = row.querySelector('[name=role]').value;
      return group ? (v.startsWith('id:') ? { group, role_id: v.slice(3) } : { group, role: v }) : null;
    }).filter(Boolean);
    try {
      await api('/sso/connection', { method: 'PUT', body: {
        issuer: f.issuer.value, client_id: f.client_id.value, client_secret: f.client_secret.value || undefined,
        authorization_endpoint: f.authorization_endpoint.value, token_endpoint: f.token_endpoint.value, jwks_uri: f.jwks_uri.value,
        email_domains: f.email_domains.value, groups_claim: f.groups_claim.value, role_mappings: mappings, default_role: f.default_role.value || null,
        jit_enabled: f.jit_enabled.checked, sync_roles: f.sync_roles.checked, enforce: f.enforce.checked, enabled: f.enabled.checked } });
      toast('Single sign-on saved', 'ok');
      ssoTab(el);
    } catch (e2) { err.textContent = e2.message; }
  });
}
