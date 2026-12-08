import { api, flushQueue, flushRemovals, queuedSales, ping } from './api.js';
import { state, setToken, can, currentRegister, restorePlatformToken } from './state.js';
import { esc, pinPad, toast, errorToast } from './ui.js';
import { openHelp } from './help.js';
import { openStore, getSnapshot, setSnapshot, deleteSnapshot } from './localStore.js';

const ROUTES = {
  login: { load: () => import('./views/login.js'), public: true },
  sso: { load: () => import('./views/sso.js'), public: true },
  signup: { load: () => import('./views/signup.js'), public: true },
  forgot: { load: () => import('./views/forgot.js'), public: true },
  // Opened from an email, possibly in a browser that is already signed in.
  reset: { load: () => import('./views/reset.js'), public: true, anyone: true },
  verify: { load: () => import('./views/verify.js'), public: true, anyone: true },
  invite: { load: () => import('./views/invite.js'), public: true, anyone: true },
  pos: { load: () => import('./views/pos.js'), label: 'Sell', perm: 'pos.sell', full: true },
  sales: { load: () => import('./views/sales.js'), label: 'Sales', perm: 'sales.view' },
  // US-409: table service, only shown when a store has tables.
  tables: { load: () => import('./views/tables.js'), label: 'Tables', perm: 'pos.sell', when: (me) => me.features?.table_service !== false && me.stores?.some((s) => s.has_tables) },
  kitchen: { load: () => import('./views/kitchen.js'), label: 'Kitchen', perm: 'pos.sell', when: (me) => me.features?.table_service !== false && me.stores?.some((s) => s.has_tables) },
  shift: { load: () => import('./views/shift.js'), label: 'Shift', perm: 'shift.operate' },
  products: { load: () => import('./views/products.js'), label: 'Products', perm: 'products.manage' },
  modifiers: { load: () => import('./views/modifiers.js'), perm: 'products.manage' },
  'price-lists': { load: () => import('./views/priceLists.js'), perm: 'products.manage' },
  'store-catalog': { load: () => import('./views/storeCatalog.js'), label: 'Store catalog', perm: 'products.manage', when: (me) => me.stores?.length > 1 || Boolean(me.user?.store_ids) },
  privacy: { load: () => import('./views/privacy.js'), perm: 'settings.manage' },
  registers: { load: () => import('./views/registers.js'), perm: 'reports.view' },
  customers: { load: () => import('./views/customers.js'), label: 'Customers', perm: 'customers.manage' },
  campaigns: { load: () => import('./views/campaigns.js'), perm: 'customers.manage' },
  inventory: { load: () => import('./views/inventory.js'), label: 'Inventory', perm: 'inventory.manage' },
  purchasing: { load: () => import('./views/purchasing.js'), label: 'Purchasing', perm: 'inventory.manage' },
  'stock-counts': { load: () => import('./views/stockCounts.js'), perm: 'inventory.manage' },
  'stock-transfers': { load: () => import('./views/stockTransfers.js'), perm: 'inventory.manage' },
  'head-office': { load: () => import('./views/headOffice.js'), label: 'Head office', perm: 'reports.view', when: (me) => me.stores?.length > 1 },
  reports: { load: () => import('./views/reports.js'), label: 'Reports', perm: 'reports.view' },
  analytics: { load: () => import('./views/analytics.js'), perm: 'reports.view' },
  staff: { load: () => import('./views/staff.js'), label: 'Staff', perm: 'staff.manage' },
  settings: { load: () => import('./views/settings.js'), label: 'Settings', perm: null },
  platform: { load: () => import('./views/platform.js'), label: 'Platform', platform: true },
  metrics: { load: () => import('./views/metrics.js'), label: 'Metrics', platform: true },
  'help-admin': { load: () => import('./views/helpAdmin.js'), label: 'Help centre', platform: true },
  flags: { load: () => import('./views/flags.js'), label: 'Flags', platform: true },
  health: { load: () => import('./views/health.js'), label: 'Health', platform: true },
  compliance: { load: () => import('./views/compliance.js'), label: 'Compliance', platform: true },
  // My account: two-factor sign-in and sessions. Reached from the name in the top bar.
  account: { load: () => import('./views/account.js'), both: true },
};

let currentView = null;

export function go(path) {
  if (location.hash === `#/${path}`) route();
  else location.hash = `#/${path}`;
}

function defaultRoute() {
  if (state.me?.scope === 'platform') return 'platform';
  for (const name of ['pos', 'reports', 'sales']) if (can(ROUTES[name].perm)) return name;
  return 'settings';
}

// TE-06: the signed-in session is kept on the device, so a till reloaded
// while offline opens straight onto the sales screen. The snapshot belongs to
// one session token and is deleted at sign-out.
const sessionTag = (token) => (token ? token.slice(-24) : null);

export async function loadMe() {
  try {
    state.me = await api('/auth/me');
  } catch (err) {
    const snap = err.network ? getSnapshot('me') : null;
    if (!snap || snap.session !== sessionTag(state.token)) throw err;
    state.me = snap.me;
    return state.me;
  }
  if (state.me?.scope === 'tenant') setSnapshot('me', { session: sessionTag(state.token), me: state.me }).catch(() => {});
  return state.me;
}

export async function signIn(token) {
  setToken(token);
  await loadMe();
  flushQueue();
  go(defaultRoute());
}

export function signOut() {
  // End the session on the server too (best effort: the device may be offline).
  if (state.token) api('/auth/logout', { method: 'POST' }).catch(() => {});
  setToken(null);
  state.me = null;
  deleteSnapshot('me').catch(() => {});
  go('login');
}

async function route() {
  const [name = '', ...params] = location.hash.replace(/^#\/?/, '').split('/');
  let def = ROUTES[name];

  if (!state.token) {
    if (!def?.public) return go('login');
  } else if (!state.me) {
    try {
      await loadMe();
    } catch (err) {
      if (err.network) {
        document.getElementById('app').innerHTML = '<div class="boot">Cannot reach the server. Retrying…</div>';
        setTimeout(route, 3000);
        return;
      }
      return signOut();
    }
  }
  if (state.me && (!def || (def.public && !def.anyone))) return go(defaultRoute());
  if (state.me && def.platform && !state.me.is_platform_admin) return go(defaultRoute());
  if (state.me?.scope === 'platform' && !def.platform && !def.anyone && !def.both) return go('platform');
  // US-206: the business requires two-factor sign-in and this person has not set it up.
  if (state.me?.mfa_setup_required && name !== 'account' && !def.public) return go('account');
  // US-106: a closed business only has Settings (to export or reopen) and My account.
  if (state.me?.tenant?.closed_at && !['settings', 'account'].includes(name) && !def.public) return go('settings');
  if (def.perm && !can(def.perm)) return go(defaultRoute());

  currentView?.destroy?.();
  currentView = null;
  const mod = await def.load();
  const root = document.getElementById('app');
  if (def.public) {
    root.innerHTML = '';
    currentView = mod;
    return mod.render(root, params);
  }
  renderShell(root, name);
  currentView = mod;
  const main = root.querySelector('.main');
  main.innerHTML = '';
  if (!def.full) main.innerHTML = '<div class="page"></div>';
  try {
    await mod.render(def.full ? main : main.firstElementChild, params);
  } catch (err) {
    errorToast(err);
  }
}

function renderShell(root, active) {
  const me = state.me;
  const platform = me.scope === 'platform';
  const links = Object.entries(ROUTES)
    .filter(([, r]) => !r.public && r.label)
    .filter(([, r]) => (r.platform ? me.is_platform_admin : !platform && (!r.perm || can(r.perm))))
    .filter(([, r]) => !r.when || r.when(me))
    .map(([k, r]) => `<a href="#/${k}" class="${k === active ? 'active' : ''}">${r.label}</a>`).join('');
  const reg = currentRegister();
  const trial = !platform && me.tenant.subscription_status === 'trialing'
    ? Math.ceil((new Date(me.tenant.trial_ends_at) - Date.now()) / 86_400_000) : null;
  let banner = '';
  if (!platform && me.tenant.closed_at) {
    banner = `<div class="banner danger">This business is closed and will be permanently deleted on
      ${esc(new Date(me.tenant.deletion_due_at).toLocaleDateString())}. <a href="#/settings">Download your data or reopen it</a>.</div>`;
  } else if (!platform && me.impersonation) {
    banner = `<div class="banner danger" data-support>Support session: you are signed in as <b>${esc(me.user.name.replace(/^.* as /, ''))}</b>
      until ${esc(new Date(me.impersonation.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}. Everything you do is recorded.
      <button class="btn sm" data-end-support>End support session</button></div>`;
  } else if (!platform && !me.subscription_ok) {
    banner = me.tenant.subscription_status === 'canceled'
      ? `<div class="banner danger">Your subscription has ended. Selling is paused until you <a href="#/settings">choose a plan</a>.</div>`
      : `<div class="banner danger">Your free trial has ended. Selling is paused until you <a href="#/settings">choose a plan</a>.</div>`;
  } else if (!platform && me.tenant.subscription_status === 'past_due') {
    banner = `<div class="banner danger">Your last subscription payment failed. We will retry it, but to avoid the account being suspended
      <a href="#/settings">update your card or pay now</a>.</div>`;
  } else if (trial !== null && trial <= 7) {
    banner = `<div class="banner warn">${trial} day${trial === 1 ? '' : 's'} left in your free trial. <a href="#/settings">Choose a plan</a></div>`;
  }
  root.innerHTML = `
    <div class="shell">
      <div>
        <header class="topbar">
          <a class="brand" href="#/"><span class="brand-mark">T</span><span>TillCloud</span></a>
          ${platform ? '<span class="tenant-name">Platform console</span>' : `<span class="tenant-name" title="${esc(me.tenant.name)}">${esc(me.tenant.name)}</span>`}
          <nav class="nav">${links}</nav>
          <div class="right">
            <span class="net ${state.online ? 'online' : 'offline'}" data-net></span>
            ${!platform && reg ? `<span class="badge" title="This device">${esc(reg.name)}</span>` : ''}
            <a class="who" href="#/account" title="My account: two-factor sign-in and devices"><b>${esc(me.user.name)}</b><span>${platform ? 'platform admin' : esc(me.user.role_name || me.user.role)}</span></a>
            ${!platform && !me.impersonation ? '<button class="btn sm" data-switch title="Switch user with a PIN">Switch user</button>' : ''}
            <button class="btn sm ghost" data-help-panel title="Help for this screen">Help</button>
            <button class="btn sm ghost" data-signout>Sign out</button>
          </div>
        </header>
        ${banner}
      </div>
      <main class="main"></main>
    </div>`;
  updateNet();
  root.querySelector('[data-signout]').addEventListener('click', signOut);
  root.querySelector('[data-help-panel]').addEventListener('click', () => openHelp({ context: active }));
  root.querySelector('[data-switch]')?.addEventListener('click', switchUser);
  root.querySelector('[data-end-support]')?.addEventListener('click', async () => {
    await api('/auth/impersonation/end', { method: 'POST' }).catch(() => {});
    if (!restorePlatformToken()) setToken(null);
    location.hash = '#/platform';
    location.reload();
  });
}

function updateNet() {
  const el = document.querySelector('[data-net]');
  if (!el) return;
  const q = state.me?.tenant ? queuedSales().length : 0;
  el.className = `net ${state.online ? 'online' : 'offline'}`;
  el.textContent = state.online ? (q ? `Syncing ${q}` : 'Online') : `Offline${q ? ` · ${q} queued` : ''}`;
}

/** US-204: hand the till to another staff member with their PIN. */
async function switchUser() {
  const pin = await pinPad('Switch user', 'Enter your staff PIN');
  if (!pin) return;
  try {
    const { token } = await api('/auth/pin', { method: 'POST', body: { pin } });
    setToken(token);
    await loadMe();
    toast(`Signed in as ${state.me.user.name}`, 'ok');
    flushQueue({ now: true });
    route();
  } catch (err) {
    errorToast(err);
  }
}

// ---------------------------------------------------------------- idle lock (US-207)

let lockOpen = false;
/** Covers the screen until someone enters a staff PIN (or signs in again). */
async function lock() {
  if (lockOpen || !state.token || !state.me || state.me.scope !== 'tenant') return;
  lockOpen = true;
  document.body.classList.add('locked');
  try {
    for (;;) {
      const pin = await pinPad('Locked after inactivity', 'Enter a staff PIN to continue, or close this to sign in with a password');
      if (!pin) { signOut(); return; }
      try {
        const { token } = await api('/auth/pin', { method: 'POST', body: { pin } });
        setToken(token);
        await loadMe();
        toast(`Unlocked by ${state.me.user.name}`, 'ok');
        flushQueue({ now: true });
        route();
        return;
      } catch (err) {
        errorToast(err);
        if (err.status === 401 && err.data?.session_ended) { signOut(); return; }
      }
    }
  } finally {
    lockOpen = false;
    document.body.classList.remove('locked');
  }
}

// Lock this screen when nobody has touched it for the business's idle time,
// and tell the server about activity so it does not lock a busy device.
let lastActivity = Date.now();
let lastBeat = Date.now();
for (const ev of ['pointerdown', 'keydown', 'touchstart']) {
  window.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true });
}
setInterval(() => {
  const minutes = state.me?.tenant?.idle_lock_minutes;
  if (!minutes || !state.online || lockOpen) return;
  if (Date.now() - lastActivity > minutes * 60_000) { lock(); return; }
  if (lastActivity > lastBeat && Date.now() - lastBeat > 60_000) {
    lastBeat = Date.now();
    api('/auth/me').catch(() => {});
  }
}, 15_000);

// US-904: a device that is a register reports in every minute (also while
// locked), with the number of offline sales it is holding.
// US-301: made once per browser and kept, so a register knows which device it runs on.
function deviceId() {
  let id = localStorage.getItem('pos.device');
  if (!id) localStorage.setItem('pos.device', (id = crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`));
  return id;
}

function registerHeartbeat() {
  const reg = state.me?.scope === 'tenant' && can('pos.sell') ? currentRegister() : null;
  if (!reg || !state.online) return;
  flushRemovals();
  api(`/registers/${reg.id}/heartbeat`, { method: 'POST', body: { queued_sales: queuedSales().length, app_version: '1', device_id: deviceId(),
    // F11: the server compares this with its own clock and flags a till that has drifted.
    client_time: new Date().toISOString() } }).catch(() => {});
}
setInterval(registerHeartbeat, 60_000);
setTimeout(registerHeartbeat, 5_000);

window.addEventListener('pos:locked', lock);
window.addEventListener('pos:mfa-setup', () => { if (!location.hash.startsWith('#/account')) loadMe().then(() => go('account')).catch(() => {}); });
window.addEventListener('hashchange', route);
// US-1305: context links to help articles, anywhere in the app.
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-help]');
  if (!a) return;
  e.preventDefault();
  openHelp({ slug: a.dataset.help });
});
window.addEventListener('pos:signed-out', () => { state.me = null; go('login'); toast('Please sign in again'); });
window.addEventListener('pos:network', updateNet);
window.addEventListener('pos:queue', updateNet);
window.addEventListener('pos:synced', (e) => toast(`${e.detail} offline sale${e.detail === 1 ? '' : 's'} synced`, 'ok'));
// TE-06: the app shell is kept for offline use by a service worker (secure
// contexts only: HTTPS, or localhost in development).
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
// The local store is loaded before anything reads queued sales or snapshots.
openStore().finally(() => {
  ping();
  route();
});
