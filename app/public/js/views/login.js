import { api } from '../api.js';
import { signIn } from '../app.js';
import { esc, formValues } from '../ui.js';
import { rememberEmail } from './forgot.js';
import { checkEmailHtml, bindResend } from './verify.js';

export function render(root) {
  root.innerHTML = `
    <div class="auth">
      <div class="card">
        <div class="brand"><span class="brand-mark">T</span><span>TillCloud POS</span></div>
        <form data-form class="stack">
          <h1>Sign in</h1>
          <label class="field"><span>Email</span><input type="email" name="email" autocomplete="username" required></label>
          <label class="field"><span>Password</span><input type="password" name="password" autocomplete="current-password" required></label>
          <p class="small field-hint right"><a href="#/forgot" data-forgot>Forgot password?</a></p>
          <label class="field"><span>Business ID <span class="muted">(optional)</span></span>
            <input type="text" name="tenant_slug" placeholder="e.g. kofis-corner" autocapitalize="off"></label>
          <p class="error-text" data-error></p>
          <button class="btn primary block lg" type="submit">Sign in</button>
          <button class="btn block" type="button" data-sso>Sign in with SSO</button>
        </form>
        <div data-choose class="hidden stack"></div>
        <p class="muted small" style="margin-top:1.25rem">New business? <a href="#/signup">Start a 14-day free trial</a></p>
      </div>
    </div>`;

  const form = root.querySelector('[data-form]');
  const error = root.querySelector('[data-error]');
  const choose = root.querySelector('[data-choose]');
  let creds = null;
  // US-1403: single sign-on through the business's identity provider.
  root.querySelector('[data-sso]').addEventListener('click', async () => {
    const email = form.querySelector('[name=email]');
    error.textContent = '';
    if (!email.value || !email.checkValidity()) { error.textContent = 'Enter your work email, then choose Sign in with SSO.'; email.focus(); return; }
    try { await (await import('./sso.js')).startSso(email.value); } catch (err) { error.textContent = err.message; }
  });
  root.querySelector('[data-forgot]').addEventListener('click', () => rememberEmail(form.querySelector('[name=email]')));
  // US-107: on a business's own domain, sign in to that business.
  api('/public/branding').then((b) => {
    if (!b.business) return;
    root.querySelector('.brand span:last-child').textContent = b.business;
    form.querySelector('h1').textContent = `Sign in to ${b.business}`;
    const slug = form.querySelector('[name=tenant_slug]');
    slug.value = b.slug;
    slug.closest('label').hidden = true;
  }).catch(() => {});

  async function attempt(body, path = '/auth/login') {
    error.textContent = '';
    try {
      const res = await api(path, { method: 'POST', body });
      if (res.token) return signIn(res.token);
      if (res.mfa_required) return showMfa(res.mfa_token);
      creds = body;
      showChoices(res);
    } catch (err) {
      if (err.data?.verify_required) {
        form.classList.add('hidden');
        choose.classList.remove('hidden');
        choose.innerHTML = `${checkEmailHtml(body.email)}<button class="btn ghost" data-back>← Back</button>`;
        bindResend(choose, body.email);
        choose.querySelector('[data-back]').addEventListener('click', () => {
          choose.classList.add('hidden');
          form.classList.remove('hidden');
        });
        return;
      }
      error.textContent = err.message;
      if (err.data?.sso_required) (await import('./sso.js')).startSso(body.email).catch((e) => { error.textContent = e.message; });
    }
  }

  // US-206: second step for people with two-factor sign-in.
  function showMfa(mfaToken) {
    form.classList.add('hidden');
    choose.classList.remove('hidden');
    let recovery = false;
    const draw = (err = '') => {
      choose.innerHTML = `
        <form class="stack" data-mfa>
          <h1>Enter your code</h1>
          <p class="muted">${recovery ? 'Enter one of the recovery codes you saved when you turned on two-factor sign-in. Each works once.'
            : 'Open your authenticator app and enter the 6-digit code for TillCloud.'}</p>
          <input class="code-input" name="code" required autocomplete="one-time-code" ${recovery ? 'placeholder="XXXX-XXXX" maxlength="9"'
            : 'inputmode="numeric" placeholder="000000" maxlength="7"'}>
          <p class="error-text">${esc(err)}</p>
          <button class="btn primary block lg">Verify</button>
          <div class="row between small">
            <button type="button" class="link" data-toggle>${recovery ? 'Use my authenticator app' : 'Use a recovery code'}</button>
            <button type="button" class="link" data-back>Back to sign in</button>
          </div>
        </form>`;
      const f = choose.querySelector('[data-mfa]');
      f.code.focus();
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const res = await api('/auth/mfa/verify', { method: 'POST', body: { mfa_token: mfaToken, code: f.code.value } });
          signIn(res.token);
        } catch (err) {
          if (err.data?.restart) { back(); error.textContent = err.message; return; }
          draw(err.message);
        }
      });
      choose.querySelector('[data-toggle]').addEventListener('click', () => { recovery = !recovery; draw(); });
      choose.querySelector('[data-back]').addEventListener('click', back);
    };
    const back = () => {
      choose.classList.add('hidden');
      form.classList.remove('hidden');
    };
    draw();
  }

  function showChoices(res) {
    form.classList.add('hidden');
    choose.classList.remove('hidden');
    choose.innerHTML = `
      <h1>Choose a business</h1>
      <div class="choice-list">
        ${res.choose.map((t) => `<button class="btn" data-slug="${esc(t.slug)}" ${t.status === 'suspended' ? 'disabled' : ''}>
            <span><b>${esc(t.name)}</b><br><span class="muted small">${esc(t.slug)}${t.status === 'suspended' ? ' · suspended' : ''}</span></span>
            <span class="badge">${esc(t.role)}</span></button>`).join('')}
        ${res.platform_admin ? '<button class="btn" data-platform><b>Platform console</b><span class="badge brand">admin</span></button>' : ''}
      </div>
      <button class="btn ghost" data-back>← Back</button>`;
    choose.querySelectorAll('[data-slug]').forEach((b) =>
      b.addEventListener('click', () => attempt({ ...creds, tenant_slug: b.dataset.slug })));
    choose.querySelector('[data-platform]')?.addEventListener('click', () => attempt(creds, '/auth/platform'));
    choose.querySelector('[data-back]').addEventListener('click', () => {
      choose.classList.add('hidden');
      form.classList.remove('hidden');
    });
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    attempt(formValues(form));
  });
}
