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
  'customers.manage': 'View customers, their purchase history and points, and edit them',
  'reports.view': 'View reports and dashboard',
  'staff.manage': 'Invite staff and change roles',
  'settings.manage': 'Change business settings, stores and registers',
  'billing.manage': 'Manage subscription',
  'audit.view': 'View the audit log',
};

export const ROLES = {
  owner: Object.keys(PERMISSIONS),
  manager: ['pos.sell', 'sales.view', 'sales.refund', 'shift.operate', 'approve', 'products.manage',
    'inventory.manage', 'customers.manage', 'reports.view', 'staff.manage', 'audit.view'],
  cashier: ['pos.sell', 'sales.view', 'shift.operate'],
  accountant: ['sales.view', 'reports.view', 'audit.view'],
  readonly: ['reports.view'],
};

// Largest discount (percent of a line) a built-in role may give without
// approval (US-403); custom roles carry their own limit.
export const DISCOUNT_LIMIT_PCT = { owner: 100, manager: 100, cashier: 10, accountant: 0, readonly: 0 };

export const BUILTIN_ROLES = Object.keys(ROLES);

export function permissionsFor(role) {
  return ROLES[role] || [];
}

/** Built-in roles that include a permission (for SQL: role = ANY($n)). */
export function builtinRolesWith(permission) {
  return BUILTIN_ROLES.filter((r) => ROLES[r].includes(permission));
}

/**
 * SQL condition: membership `alias` has `permission`, through a built-in role
 * or a custom role. `p` is the placeholder number for the permission and
 * `p + 1` for the list of built-in roles; pass both from sqlHasPermissionParams.
 */
export function sqlHasPermission(alias, p) {
  return `(${alias}.role = ANY($${p + 1}::text[]) OR EXISTS (
    SELECT 1 FROM roles r WHERE r.id = ${alias}.role_id AND $${p}::text = ANY(r.permissions)))`;
}
export const sqlHasPermissionParams = (permission) => [permission, builtinRolesWith(permission)];

// US-206: anyone who can manage people, settings or money, or approve
// overrides, counts as a manager for "require two-factor sign-in".
export const SENSITIVE_PERMISSIONS = ['staff.manage', 'settings.manage', 'billing.manage', 'approve'];
export const needsMfa = (permissions) => permissions.some((p) => SENSITIVE_PERMISSIONS.includes(p));
export const SENSITIVE_BUILTIN_ROLES = BUILTIN_ROLES.filter((r) => needsMfa(ROLES[r]));
