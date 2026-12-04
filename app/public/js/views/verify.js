// US-101: "check your email" panel, and the landing page for the emailed
// confirmation link (#/verify/<token>).
import { api } from '../api.js';
import { signIn, go } from '../app.js';
import { esc, toast } from '../ui.js';

/** Panel shown after sign-up, or when an unconfirmed person tries to sign in. */
export function checkEmailHtml(email) {
  return `
    <div class="stack" role="status">
      <h1>Check your email</h1>
      <p>We sent a confirmation link to <b>${esc(email)}</b>. Open it to finish setting up and sign in.</p>
      <p class="muted small">The link works for 48 hours. Nothing arrived? Check your spam folder or
        <button type="button" class="link" data-resend>send it again</button>.</p>
      <p class="muted small" data-resent></p>
    </div>`;
}

export function bindResend(root, email) {
  root.querySelector('[data-resend]')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    const out = root.querySelector('[data-resent]');
    try {
      const res = await api('/auth/verify/resend', { method: 'POST', body: { email } });
      out.textContent = res.message;
    } catch (err) {
      out.textContent = err.message;
    } finally {
      e.target.disabled = false;
    }
  });
}

export async function render(root, [token = ''] = []) {
  history.replaceState(null, '', '#/verify');
  root.innerHTML = `
    <div class="auth">
      <div class="card stack">
        <div class="brand"><span class="brand-mark">T</span><span>TillCloud POS</span></div>
        <div data-body><h1>Confirming your email…</h1></div>
        <p class="muted small"><a href="#/login">← Back to sign in</a></p>
      </div>
    </div>`;
  const body = root.querySelector('[data-body]');
  if (!token) {
    body.innerHTML = '<h1>Confirmation link missing</h1><p>Open the link from your email again.</p>';
    return;
  }
  try {
    const res = await api('/auth/verify', { method: 'POST', body: { token } });
    toast('Email confirmed. Welcome!');
    if (res.token) await signIn(res.token);
    else go('login');
  } catch (err) {
    body.innerHTML = `<h1>Could not confirm</h1><p>${esc(err.message)}</p>`;
  }
}
