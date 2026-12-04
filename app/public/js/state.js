// Session state shared by all views.
export const state = {
  token: localStorage.getItem('pos.token') || null,
  me: null,
  online: navigator.onLine,
};

export function setToken(token) {
  state.token = token;
  if (token) localStorage.setItem('pos.token', token);
  else localStorage.removeItem('pos.token');
}

export function can(permission) {
  return Boolean(state.me?.permissions?.includes(permission));
}

export function tenantKey(suffix) {
  return `pos.${state.me?.tenant?.id || 'none'}.${suffix}`;
}

/** The register this device is used as (chosen once per device and business). */
export function currentRegister() {
  const id = localStorage.getItem(tenantKey('register'));
  return state.me?.registers?.find((r) => r.id === id) || null;
}

export function setRegister(id) {
  localStorage.setItem(tenantKey('register'), id);
}

export function storeName(storeId) {
  return state.me?.stores?.find((s) => s.id === storeId)?.name || '';
}
