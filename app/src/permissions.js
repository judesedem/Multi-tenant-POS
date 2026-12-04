// Role-based access control (US-202). Permissions are always checked on the
// server; the browser only uses this list to hide screens.

export const PERMISSIONS = {
  'pos.sell': 'Ring up sales',
  'sales.view': 'View sales and receipts',
  'sales.refund': 'Refund sales',
  'shift.operate': 'Open/close shifts and record cash movements',
  'approve': 'Approve refunds, large discounts and paid-outs',
  'products.manage': 'Create and edit products, categories and taxes',
  'inventory.manage': 'View stock levels, adjust stock and set reorder points',
  'reports.view': 'View reports and dashboard',
  'staff.manage': 'Invite staff and change roles',
  'settings.manage': 'Change business settings, stores and registers',
  'billing.manage': 'Manage subscription',
  'audit.view': 'View the audit log',
};

export const ROLES = {
  owner: Object.keys(PERMISSIONS),
  manager: ['pos.sell', 'sales.view', 'sales.refund', 'shift.operate', 'approve', 'products.manage',
    'inventory.manage', 'reports.view', 'staff.manage', 'audit.view'],
  cashier: ['pos.sell', 'sales.view', 'shift.operate'],
  accountant: ['sales.view', 'reports.view', 'audit.view'],
  readonly: ['reports.view'],
};

// Largest discount (percent of a line) a role may give without approval (US-403).
export const DISCOUNT_LIMIT_PCT = { owner: 100, manager: 100, cashier: 10, accountant: 0, readonly: 0 };

export function permissionsFor(role) {
  return ROLES[role] || [];
}

export function can(role, permission) {
  return permissionsFor(role).includes(permission);
}
