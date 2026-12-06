import { withTenant } from './db.js';

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const badRequest = (msg, details) => new HttpError(400, msg, details);
export const forbidden = (msg = 'You do not have permission to do that') => new HttpError(403, msg);
export const notFound = (msg = 'Not found') => new HttpError(404, msg);
export const conflict = (msg) => new HttpError(409, msg);

/** Run fn inside a transaction bound to the requester's tenant. */
export function tx(req, fn, { retries = 0, retryOn = null } = {}) {
  return withTenant(req.auth.tenantId, fn, { storeIds: req.auth.storeIds, retries, retryOn });
}

/** Append an audit event (US-1201). Must be called with a tenant-bound client. */
export async function audit(client, req, action, entity = '', entityId = '', details = {}) {
  await client.query(
    `INSERT INTO audit_log (tenant_id, member_id, actor_name, action, entity, entity_id, details, impersonation_id)
     VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7)`,
    [req.auth?.memberId || null, req.auth?.name || 'system', action, entity, String(entityId || ''), details, req.auth?.impersonationId || null],
  );
}

export function str(value, { field, max = 200, required = false } = {}) {
  const s = value == null ? '' : String(value).trim();
  if (required && !s) throw badRequest(`${field} is required`);
  if (s.length > max) throw badRequest(`${field} is too long (max ${max})`);
  return s;
}

export function int(value, { field, min = -Infinity, max = Infinity, required = true } = {}) {
  if (value == null || value === '') {
    if (required) throw badRequest(`${field} is required`);
    return null;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${field} must be a whole number between ${min} and ${max}`);
  return n;
}

export function uuid(value, field = 'id') {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) throw badRequest(`${field} is not a valid id`);
  return value;
}

/** Parse a YYYY-MM-DD date or fall back to a default. */
export function date(value, fallback) {
  if (!value) return fallback;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw badRequest('Dates must be YYYY-MM-DD');
  return value;
}
