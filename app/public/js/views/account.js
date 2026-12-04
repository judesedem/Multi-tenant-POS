// My account: two-factor sign-in (US-206) and signed-in devices (US-207).
// Owners also set the business's sign-in rules here.
import { api } from '../api.js';
import { loadMe, go } from '../app.js';
import { state, can } from '../state.js';
import { esc, modal, toast, errorToast, formValues, statusBadge, fmtDateTime, confirmDialog } from '../ui.js';

const METHOD = { password: 'Password', pin: 'Staff PIN', email_link: 'Email link' };

function deviceName(ua = '') {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox'
    : /Safari\//.test(ua) ? 'Safari' : /node|undici/i.test(ua) ? 'App or script' : 'Browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

export async function render(root) {
  const tenantScope = state.me.scope === 'tenant';
  root.innerHTML = `
    <h1>My account</h1>
    ${state.me.mfa_setup_required ? `<div class="banner warn" style="margin-bottom:1rem;border-radius:var(--radius)">
      <b>${esc(state.me.tenant.name)}</b> requires two-factor sign-in for your role. Turn it on below to continue.</div>` : ''}
    <div class="grid-2">
      <div class="card stack" data-mfa></div>
      ${tenantScope && can('settings.manage') ? '<form class="card stack" data-rules></form>' : ''}
    </div>
    <div class="card stack" style="margin-top:1rem" data-sessions><div class="empty">Loading…</div></div>`;
  const $ = (s) => root.querySelector(s);

  // ---------------------------------------------------------------- two-factor
  function drawMfa() {
    const on = state.me.user.mfa_enabled;
    $('[data-mfa]').innerHTML = `
      <div class="row between"><h2>Two-factor sign-in</h2>${on ? statusBadge('On', 'ok') : statusBadge('Off', 'warn')}</div>
      <p class="muted">${on
        ? 'When you sign in with your password, you also enter a code from your authenticator app.'
        : 'Protect your account with a code from an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password and others) as well as your password.'}</p>
      <div class="row">${on
        ? '<button class="btn" data-codes>New recovery codes</button><button class="btn danger" data-off>Turn off</button>'
        : '<button class="btn primary" data-on>Turn on two-factor sign-in</button>'}</div>`;
    $('[data-on]')?.addEventListener('click', () => setup().catch(errorToast));
    $('[data-off]')?.addEventListener('click', () => confirmIdentity('Turn off two-factor sign-in', 'Turn off', async (body) => {
      await api('/auth/mfa/disable', { method: 'POST', body });
      toast('Two-factor sign-in is off', 'ok');
    }));
    $('[data-codes]')?.addEventListener('click', () => confirmIdentity('New recovery codes', 'Create new codes', async (body) => {
      const r = await api('/auth/mfa/recovery-codes', { method: 'POST', body });
      showCodes(r.recovery_codes);
    }));
  }

  async function setup() {
    const s = await api('/auth/mfa/setup', { method: 'POST' });
    modal({
      title: 'Turn on two-factor sign-in',
      body: `<div class="stack">
        <p><b>1.</b> In your authenticator app, add an account and scan this code.</p>
        <div class="row" style="align-items:flex-start;gap:1.25rem">
          <div class="qr" role="img" aria-label="QR code for your authenticator app">${s.qr_svg}</div>
          <div class="stack small"><span class="muted">Can't scan it? Enter this key instead:</span>
            <span class="secret">${esc(s.secret)}</span>
            <span class="muted">Type: time-based · 6 digits · 30 seconds</span></div>
        </div>
        <p><b>2.</b> Enter the 6-digit code the app shows.</p>
        <input class="code-input" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="000000">
        <p class="error-text" data-err></p></div>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-go>Turn on</button>',
      onOpen: (el, close) => {
        const input = el.querySelector('[name=code]');
        const go = async () => {
          try {
            const r = await api('/auth/mfa/enable', { method: 'POST', body: { code: input.value } });
            close();
            await loadMe();
            drawMfa();
            showCodes(r.recovery_codes);
          } catch (err) {
            el.querySelector('[data-err]').textContent = err.message;
          }
        };
        el.querySelector('[data-go]').addEventListener('click', go);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
        setTimeout(() => input.focus(), 0);
      },
    });
  }

  function showCodes(codes) {
    const text = `TillCloud recovery codes for ${state.me.user.name}\nEach code works once.\n\n${codes.join('\n')}\n`;
    modal({
      title: 'Save your recovery codes',
      body: `<div class="stack">
        <p>If you lose your phone, each of these codes lets you sign in once. Keep them somewhere safe, like a password manager.
          <b>They will not be shown again.</b></p>
        <div class="codes">${codes.map((c) => `<span>${esc(c)}</span>`).join('')}</div>
        <div class="row"><button class="btn" data-copy>Copy</button><button class="btn" data-download>Download</button></div>
        <label class="checkbox"><input type="checkbox" data-saved> I have saved these codes</label></div>`,
      foot: '<button class="btn primary" data-done disabled>Done</button>',
      onOpen: (el, close) => {
        el.querySelector('[data-copy]').addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(text); toast('Copied', 'ok'); } catch { toast('Copy is not available here', 'error'); }
        });
        el.querySelector('[data-download]').addEventListener('click', () => {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
          a.download = 'tillcloud-recovery-codes.txt';
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        });
        el.querySelector('[data-saved]').addEventListener('change', (e) => { el.querySelector('[data-done]').disabled = !e.target.checked; });
        el.querySelector('[data-done]').addEventListener('click', () => {
          close();
          if (location.hash.startsWith('#/account') && !state.me.mfa_setup_required && sessionStorage.getItem('pos.after-mfa')) {
            sessionStorage.removeItem('pos.after-mfa');
            go('');
          }
        });
      },
    });
  }

  function confirmIdentity(title, action, fn) {
    modal({
      title,
      body: `<form class="stack" data-f>
        <label class="field"><span>Your password</span><input type="password" name="password" required autocomplete="current-password"></label>
        <label class="field"><span>Code from your authenticator app</span>
          <input name="code" required inputmode="numeric" autocomplete="one-time-code" maxlength="7"></label>
        <p class="error-text" data-err></p></form>`,
      foot: `<button class="btn" data-close>Cancel</button><button class="btn primary" data-go>${esc(action)}</button>`,
      onOpen: (el, close) => el.querySelector('[data-go]').addEventListener('click', async () => {
        const f = el.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        try {
          await fn(formValues(f));
          close();
          await loadMe();
          drawMfa();
        } catch (err) {
          el.querySelector('[data-err]').textContent = err.message;
        }
      }),
    });
  }

  // ---------------------------------------------------------------- business rules (owners)
  function drawRules() {
    const form = $('[data-rules]');
    if (!form) return;
    const t = state.me.tenant;
    form.innerHTML = `
      <h2>Sign-in rules for ${esc(t.name)}</h2>
      <label class="checkbox"><input type="checkbox" name="require_mfa" ${t.require_mfa ? 'checked' : ''}>
        Owners, managers and anyone else who can approve, manage staff, settings or billing must use two-factor sign-in</label>
      <p class="muted small">Anyone affected who has not set it up is asked to do so the next time they use TillCloud.
        Staff PINs at the till still work, so keep PINs private.</p>
      <label class="field"><span>Lock a device after this many minutes without use</span>
        <input type="number" name="idle_lock_minutes" min="1" max="720" step="1" required value="${t.idle_lock_minutes}" style="max-width:8rem"></label>
      <p class="muted small">A locked till asks for a staff PIN; nothing on screen is visible until then.</p>
      <p class="error-text" data-err></p>
      <div class="row end"><button class="btn primary">Save rules</button></div>`;
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (!form.reportValidity()) return;
      try {
        await api('/tenant/security', { method: 'PUT', body: formValues(form) });
        await loadMe();
        toast('Sign-in rules saved', 'ok');
        drawRules();
      } catch (err) {
        form.querySelector('[data-err]').textContent = err.message;
      }
    };
  }

  // ---------------------------------------------------------------- sessions
  async function drawSessions() {
    const list = await api('/auth/sessions');
    const others = list.filter((s) => !s.current).length;
    $('[data-sessions]').innerHTML = `
      <div class="row between"><h2>Where you're signed in</h2>
        ${others ? `<button class="btn danger" data-all>Sign out ${others} other session${others === 1 ? '' : 's'}</button>` : ''}</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Device</th><th>Business</th><th>Signed in with</th><th>Started</th><th>Last active</th><th></th></tr></thead>
        <tbody>${list.map((s) => `<tr>
          <td><b>${esc(deviceName(s.user_agent))}</b> ${s.current ? statusBadge('this device', 'brand') : ''}<div class="muted small">${esc(s.ip)}</div></td>
          <td>${esc(s.tenant_name || 'Platform console')}</td>
          <td>${esc(METHOD[s.method] || s.method)}${s.mfa ? ' + code' : ''}</td>
          <td class="nowrap">${fmtDateTime(s.created_at)}</td><td class="nowrap">${fmtDateTime(s.last_seen_at)}</td>
          <td>${s.current ? '' : `<button class="btn sm" data-revoke="${s.id}">Sign out</button>`}</td></tr>`).join('')}</tbody></table></div>
      <p class="muted small">Lost a phone or left a till signed in? Sign it out here. Changing your password signs out everywhere.</p>`;
    $('[data-all]')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Sign out everywhere else?', 'Every other device and browser will need to sign in again.', { confirmText: 'Sign out', danger: true }))) return;
      const r = await api('/auth/sessions/revoke-others', { method: 'POST' });
      toast(`Signed out ${r.revoked} session${r.revoked === 1 ? '' : 's'}`, 'ok');
      drawSessions().catch(errorToast);
    });
    $('[data-sessions]').querySelectorAll('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/auth/sessions/${b.dataset.revoke}/revoke`, { method: 'POST' });
      toast('Signed out', 'ok');
      drawSessions().catch(errorToast);
    }));
  }

  if (state.me.mfa_setup_required) sessionStorage.setItem('pos.after-mfa', '1');
  drawMfa();
  drawRules();
  await drawSessions();
}
