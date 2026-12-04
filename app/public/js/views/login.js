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
        </form>
        <div data-choose class="hidden stack"></div>
        <p class="muted small" style="margin-top:1.25rem">New business? <a href="#/signup">Start a 14-day free trial</a></p>
      </div>
    </div>`;

  const form = root.querySelector('[data-form]');
  const error = root.querySelector('[data-error]');
  const choose = root.querySelector('[data-choose]');
  let creds = null;
  root.querySelector('[data-forgot]').addEventListener('click', () => rememberEmail(form.querySelector('[name=email]')));

  async function attempt(body, path = '/auth/login') {
    error.textContent = '';
    try {
      const res = await api(path, { method: 'POST', body });
      if (res.token) return signIn(res.token);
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
    }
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
