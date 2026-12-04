// US-101 / US-102: sign-up wizard. Progress is kept in this browser so the
// owner can close the tab and resume (passwords are never stored).
import { api } from '../api.js';
import { signIn, go } from '../app.js';
import { esc, formValues, toast } from '../ui.js';
import { rememberEmail } from './forgot.js';
import { checkEmailHtml, bindResend } from './verify.js';

const KEY = 'pos.signup.draft';
const TYPES = [['retail', 'Retail shop'], ['restaurant', 'Restaurant'], ['cafe', 'Café'], ['pharmacy', 'Pharmacy'],
  ['salon', 'Salon / services'], ['wholesale', 'Wholesale'], ['other', 'Other']];
const CURRENCIES = ['GHS', 'NGN', 'KES', 'ZAR', 'USD', 'EUR', 'GBP', 'XOF', 'UGX', 'TZS', 'RWF', 'CAD', 'AUD', 'INR'];

export function render(root) {
  const draft = JSON.parse(localStorage.getItem(KEY) || '{}');
  let step = Math.min(draft.step || 0, 2);
  const data = {
    business_type: 'retail', currency: 'USD', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    tax_name: 'VAT', tax_rate: '0', store_name: 'Main store', register_name: 'Till 1', ...draft.data,
  };
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [data.timezone];

  const steps = [
    () => `
      <h1>Tell us about your business</h1>
      <label class="field"><span>Business name</span><input type="text" name="business_name" required value="${esc(data.business_name)}"></label>
      <label class="field"><span>Business ID (used to sign in)</span>
        <input type="text" name="slug" required pattern="[a-z0-9][a-z0-9-]{1,40}" value="${esc(data.slug)}" placeholder="my-shop"></label>
      <div class="form-grid">
        <label class="field"><span>Type of business</span><select name="business_type">
          ${TYPES.map(([v, l]) => `<option value="${v}" ${v === data.business_type ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="field"><span>Currency</span><select name="currency">
          ${[...new Set([data.currency, ...CURRENCIES])].map((c) => `<option ${c === data.currency ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
      </div>
      <label class="field"><span>Timezone</span><select name="timezone">
        ${zones.map((z) => `<option ${z === data.timezone ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
      <label class="field"><span>Where your data is kept</span><select name="region" data-regions>
        <option value="${esc(data.region || '')}">Loading regions…</option></select>
        <span class="muted small">Your data and its backups stay in this region. It cannot be changed later.</span></label>`,
    () => `
      <h1>Tax and first store</h1>
      <div class="form-grid">
        <label class="field"><span>Tax name</span><input type="text" name="tax_name" value="${esc(data.tax_name)}"></label>
        <label class="field"><span>Tax rate (%)</span><input type="number" name="tax_rate" min="0" max="99" step="0.001" value="${esc(data.tax_rate)}"></label>
      </div>
      <label class="checkbox"><input type="checkbox" name="tax_inclusive" ${data.tax_inclusive ? 'checked' : ''}> My prices already include tax</label>
      <div class="form-grid">
        <label class="field"><span>Store name</span><input type="text" name="store_name" required value="${esc(data.store_name)}"></label>
        <label class="field"><span>First till / register</span><input type="text" name="register_name" required value="${esc(data.register_name)}"></label>
      </div>
      <label class="field"><span>Address (printed on receipts)</span><input type="text" name="address" value="${esc(data.address)}"></label>`,
    () => `
      <h1>Create your owner account</h1>
      <label class="field"><span>Your name</span><input type="text" name="owner_name" required value="${esc(data.owner_name)}"></label>
      <label class="field"><span>Email</span><input type="email" name="email" required value="${esc(data.email)}"></label>
      <p class="muted small field-hint">Already use TillCloud with this email? Enter that account's password to add this business to it.
        <a href="#/forgot" data-forgot>Forgot password?</a></p>
      <label class="field"><span>Password (8+ characters)</span><input type="password" name="password" minlength="8" required autocomplete="new-password"></label>
      <label class="field"><span>Till PIN (4-6 digits, for quick sign-in at the till)</span>
        <input type="password" name="owner_pin" inputmode="numeric" pattern="\\d{4,6}" autocomplete="off"></label>
      <p class="muted small">Your 14-day free trial starts today. No card needed.</p>`,
  ];

  function draw(error = '') {
    root.innerHTML = `
      <div class="auth wide">
        <div class="card">
          <div class="brand"><span class="brand-mark">T</span><span>TillCloud POS</span></div>
          <div class="steps">${steps.map((_, i) => `<span class="${i <= step ? 'done' : ''}"></span>`).join('')}</div>
          <form class="stack" data-form novalidate>
            ${steps[step]()}
            <p class="error-text">${esc(error)}${/already exists/.test(error) ? ' <a href="#/forgot" data-forgot>Forgot password?</a>' : ''}</p>
            <div class="row between">
              ${step > 0 ? '<button type="button" class="btn" data-back>Back</button>' : '<a href="#/login">I already have an account</a>'}
              <button class="btn primary lg" type="submit">${step < steps.length - 1 ? 'Continue' : 'Create my business'}</button>
            </div>
          </form>
        </div>
      </div>`;
    const form = root.querySelector('[data-form]');
    // US-1404: data regions.
    const regionSelect = form.querySelector('[data-regions]');
    if (regionSelect) {
      api('/public/regions').then(({ regions, default: def }) => {
        const chosen = data.region || def;
        regionSelect.innerHTML = regions.map((r) => `<option value="${esc(r.code)}" ${r.code === chosen ? 'selected' : ''}>${esc(r.name)} (${esc(r.location)})</option>`).join('');
      }).catch(() => {});
    }
    const nameInput = form.querySelector('[name=business_name]');
    const slugInput = form.querySelector('[name=slug]');
    if (nameInput && slugInput) {
      let edited = Boolean(data.slug);
      slugInput.addEventListener('input', () => { edited = true; });
      nameInput.addEventListener('input', () => {
        if (!edited) slugInput.value = nameInput.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
      });
    }
    form.querySelectorAll('[data-forgot]').forEach((a) => a.addEventListener('click', () => {
      save(form);
      persist();
      rememberEmail(form.querySelector('[name=email]'));
    }));
    root.querySelector('[data-back]')?.addEventListener('click', () => { save(form); step--; persist(); draw(); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!form.reportValidity()) return;
      const values = save(form);
      if (step < steps.length - 1) {
        step++;
        persist();
        return draw();
      }
      try {
        const res = await api('/auth/signup', { method: 'POST', body: { ...data, password: values.password, owner_pin: values.owner_pin } });
        localStorage.removeItem(KEY);
        localStorage.setItem(`pos.pending-register`, res.register_id);
        if (res.verify_required) {
          root.querySelector('.card').innerHTML = `
            <div class="brand"><span class="brand-mark">T</span><span>TillCloud POS</span></div>
            ${checkEmailHtml(res.email)}`;
          return bindResend(root, res.email);
        }
        if (res.mfa_required) {
          // An existing login with two-factor sign-in added this business.
          toast('Business created. Sign in to open it.', 'ok');
          return go('login');
        }
        await signIn(res.token);
      } catch (err) {
        // US-1404: a region run by another TillCloud deployment.
        if (err.status === 421 && err.data?.app_url) return draw(`${err.message}. Open ${err.data.app_url}/#/signup to continue.`);
        draw(err.message);
      }
    });
  }

  function save(form) {
    const values = formValues(form);
    const { password, owner_pin: _pin, ...keep } = values;
    Object.assign(data, keep);
    return values;
  }
  function persist() {
    localStorage.setItem(KEY, JSON.stringify({ step, data }));
  }

  draw();
}
