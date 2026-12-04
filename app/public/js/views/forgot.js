// "Forgot password?": asks for the email and sends a reset link.
import { api } from '../api.js';
import { esc, formValues } from '../ui.js';

export const PREFILL_KEY = 'pos.forgot.email';

/** Link handler for other screens: carries over an email the person already typed. */
export function rememberEmail(input) {
  const email = input?.value.trim();
  if (email) sessionStorage.setItem(PREFILL_KEY, email);
  else sessionStorage.removeItem(PREFILL_KEY);
}

export function render(root) {
  const email = sessionStorage.getItem(PREFILL_KEY) || '';
  root.innerHTML = `
    <div class="auth">
      <div class="card">
        <div class="brand"><span class="brand-mark">T</span><span>TillCloud POS</span></div>
        <form data-form class="stack">
          <h1>Forgot your password?</h1>
          <p class="muted">Enter the email you sign in with and we will send you a link to choose a new password.</p>
          <label class="field"><span>Email</span>
            <input type="email" name="email" autocomplete="username" required value="${esc(email)}"></label>
          <p class="error-text" data-error></p>
          <button class="btn primary block lg" type="submit">Send reset link</button>
        </form>
        <div data-sent class="hidden stack" role="status"></div>
        <p class="muted small" style="margin-top:1.25rem"><a href="#/login">← Back to sign in</a></p>
      </div>
    </div>`;

  const form = root.querySelector('[data-form]');
  const error = root.querySelector('[data-error]');
  const sent = root.querySelector('[data-sent]');
  const button = form.querySelector('button');
  if (!email) form.querySelector('[name=email]').focus();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    button.disabled = true;
    try {
      const values = formValues(form);
      const res = await api('/auth/forgot', { method: 'POST', body: values });
      sessionStorage.removeItem(PREFILL_KEY);
      form.classList.add('hidden');
      sent.classList.remove('hidden');
      sent.innerHTML = `
        <h1>Check your email</h1>
        <p>${esc(res.message)}</p>
        <p class="muted small">Sent to <b>${esc(values.email)}</b>. The link works once and expires in 30 minutes.
          Nothing arrived? Check your spam folder, or <a href="#/forgot" data-again>try again</a>.</p>`;
      sent.querySelector('[data-again]').addEventListener('click', (ev) => {
        ev.preventDefault();
        sessionStorage.setItem(PREFILL_KEY, values.email);
        render(root);
      });
    } catch (err) {
      error.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });
}
