// US-1403: back from the identity provider. #/sso/<one-time code> signs in;
// #/sso/error/<message> explains what went wrong.
import { api } from '../api.js';
import { signIn } from '../app.js';
import { esc } from '../ui.js';

export async function render(root, [code = '', message = '']) {
  const panel = (html) => {
    root.innerHTML = `<div class="auth"><div class="card stack">
      <div class="brand"><span class="brand-mark">T</span><span>TillCloud POS</span></div>${html}</div></div>`;
  };
  const failed = (msg) => panel(`<h1>Single sign-on did not work</h1><p class="error-text" role="alert">${esc(msg)}</p>
    <a class="btn primary block" href="#/login">Back to sign in</a>`);
  if (code === 'error') return failed(decodeURIComponent(message || 'Single sign-on failed.'));
  panel('<h1>Signing you in…</h1>');
  try {
    const { token } = await api('/sso/exchange', { method: 'POST', body: { code: decodeURIComponent(code) } });
    await signIn(token);
  } catch (err) {
    failed(err.message);
  }
}

/** "Sign in with SSO": asks for the work email and goes to the identity provider. */
export async function startSso(email) {
  const { url } = await api('/sso/start', { method: 'POST', body: { email } });
  location.assign(url);
}
