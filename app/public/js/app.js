import { api, flushQueue, queuedSales, ping } from './api.js';
import { state, setToken, can, currentRegister } from './state.js';
import { esc, pinPad, toast, errorToast } from './ui.js';

const ROUTES = {
  login: { load: () => import('./views/login.js'), public: true },
  signup: { load: () => import('./views/signup.js'), public: true },
  forgot: { load: () => import('./views/forgot.js'), public: true },
  // Opened from an email, possibly in a browser that is already signed in.
  reset: { load: () => import('./views/reset.js'), public: true, anyone: true },
  verify: { load: () => import('./views/verify.js'), public: true, anyone: true },
  pos: { load: () => import('./views/pos.js'), label: 'Sell', perm: 'pos.sell', full: true },
  sales: { load: () => import('./views/sales.js'), label: 'Sales', perm: 'sales.view' },
  shift: { load: () => import('./views/shift.js'), label: 'Shift', perm: 'shift.operate' },
  products: { load: () => import('./views/products.js'), label: 'Products', perm: 'products.manage' },
  inventory: { load: () => import('./views/inventory.js'), label: 'Inventory', perm: 'inventory.manage' },
  purchasing: { load: () => import('./views/purchasing.js'), label: 'Purchasing', perm: 'inventory.manage' },
  reports: { load: () => import('./views/reports.js'), label: 'Reports', perm: 'reports.view' },
  staff: { load: () => import('./views/staff.js'), label: 'Staff', perm: 'staff.manage' },
  settings: { load: () => import('./views/settings.js'), label: 'Settings', perm: null },
  platform: { load: () => import('./views/platform.js'), label: 'Platform', platform: true },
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

export async function loadMe() {
  state.me = await api('/auth/me');
  return state.me;
}

export async function signIn(token) {
  setToken(token);
  await loadMe();
  flushQueue();
  go(defaultRoute());
}

export function signOut() {
  setToken(null);
  state.me = null;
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
  if (state.me?.scope === 'platform' && !def.platform && !def.anyone) return go('platform');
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
    .filter(([, r]) => !r.public)
    .filter(([, r]) => (r.platform ? me.is_platform_admin : !platform && (!r.perm || can(r.perm))))
    .map(([k, r]) => `<a href="#/${k}" class="${k === active ? 'active' : ''}">${r.label}</a>`).join('');
  const reg = currentRegister();
  const trial = !platform && me.tenant.subscription_status === 'trialing'
    ? Math.ceil((new Date(me.tenant.trial_ends_at) - Date.now()) / 86_400_000) : null;
  let banner = '';
  if (!platform && !me.subscription_ok) {
    banner = `<div class="banner danger">Your free trial has ended. Selling is paused until you <a href="#/settings">choose a plan</a>.</div>`;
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
            <div class="who"><b>${esc(me.user.name)}</b><span>${platform ? 'platform admin' : esc(me.user.role)}</span></div>
            ${!platform ? '<button class="btn sm" data-switch title="Switch user with a PIN">Switch user</button>' : ''}
            <button class="btn sm ghost" data-signout>Sign out</button>
          </div>
        </header>
        ${banner}
      </div>
      <main class="main"></main>
    </div>`;
  updateNet();
  root.querySelector('[data-signout]').addEventListener('click', signOut);
  root.querySelector('[data-switch]')?.addEventListener('click', switchUser);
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
    route();
  } catch (err) {
    errorToast(err);
  }
}

window.addEventListener('hashchange', route);
window.addEventListener('pos:signed-out', () => { state.me = null; go('login'); toast('Please sign in again'); });
window.addEventListener('pos:network', updateNet);
window.addEventListener('pos:queue', updateNet);
window.addEventListener('pos:synced', (e) => toast(`${e.detail} offline sale${e.detail === 1 ? '' : 's'} synced`, 'ok'));
ping();
route();
