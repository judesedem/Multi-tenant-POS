// Landing page for the emailed reset link: #/reset/<token>.
import { api } from '../api.js';
import { formValues } from '../ui.js';

export function render(root, [token = ''] = []) {
  // Keep the token out of the address bar and browser history once read.
  history.replaceState(null, '', '#/reset');
  root.innerHTML = `
    <div class="auth">
      <div class="card">
        <div class="brand"><span class="brand-mark">T</span><span>TillCloud POS</span></div>
        ${token ? `
        <form data-form class="stack">
          <h1>Choose a new password</h1>
          <label class="field"><span>New password (8+ characters)</span>
            <input type="password" name="password" minlength="8" required autocomplete="new-password"></label>
          <label class="field"><span>Type it again</span>
            <input type="password" name="confirm" minlength="8" required autocomplete="new-password"></label>
          <p class="error-text" data-error></p>
          <button class="btn primary block lg" type="submit">Save new password</button>
        </form>` : `
        <div class="stack">
          <h1>Reset link missing</h1>
          <p>Open the link from your email again, or <a href="#/forgot">ask for a new one</a>.</p>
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
      await api('/auth/reset', { method: 'POST', body: { token, password } });
      form.outerHTML = `
        <div class="stack" role="status">
          <h1>Password changed</h1>
          <p>You can now sign in with your new password. Any device still signed in with the old one has been signed out.</p>
          <a class="btn primary block lg" href="#/login">Sign in</a>
        </div>`;
    } catch (err) {
      error.textContent = `${err.message} `;
      if (/link/.test(err.message)) {
        const again = document.createElement('a');
        again.href = '#/forgot';
        again.textContent = 'Send a new link';
        error.append(again);
      }
      button.disabled = false;
    }
  });
}
