// Landing page for the emailed invitation: #/invite/<token> (US-201).
import { api } from '../api.js';
import { formValues } from '../ui.js';

export function render(root, [token = ''] = []) {
  // Keep the token out of the address bar and browser history once read.
  history.replaceState(null, '', '#/invite');
  root.innerHTML = `
    <div class="auth">
      <div class="card">
        <div class="brand"><span class="brand-mark">T</span><span>TillCloud POS</span></div>
        ${token ? `
        <form data-form class="stack">
          <h1>Welcome: choose your password</h1>
          <label class="field"><span>Password (8+ characters)</span>
            <input type="password" name="password" minlength="8" required autocomplete="new-password"></label>
          <label class="field"><span>Type it again</span>
            <input type="password" name="confirm" minlength="8" required autocomplete="new-password"></label>
          <p class="error-text" data-error></p>
          <button class="btn primary block lg" type="submit">Create my password</button>
        </form>` : `
        <div class="stack">
          <h1>Invitation link missing</h1>
          <p>Open the link from your invitation email again.</p>
        </div>`}
        <p class="muted small" style="margin-top:1.25rem"><a href="#/login">← Back to sign in</a></p>
      </div>
    </div>`;

  const form = root.querySelector('[data-form]');
  if (!form) return;
  const error = root.querySelector('[data-error]');
  const button = form.querySelector('button');
  form.querySelector('[name=password]').focus();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    const { password, confirm } = formValues(form);
    if (password !== confirm) {
      error.textContent = 'The two passwords do not match';
      return;
    }
    button.disabled = true;
    try {
      await api('/auth/invite', { method: 'POST', body: { token, password } });
      form.outerHTML = `
        <div class="stack" role="status">
          <h1>You are all set</h1>
          <p>You can now sign in with your email and password.</p>
          <a class="btn primary block lg" href="#/login">Sign in</a>
        </div>`;
    } catch (err) {
      error.textContent = `${err.message} `;
      button.disabled = false;
    }
  });
}
