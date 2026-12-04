import { regionForSignup } from './regions.js';
import bcrypt from 'bcryptjs';
import { badRequest, conflict } from './http.js';

export const BUSINESS_TYPES = ['retail', 'restaurant', 'cafe', 'pharmacy', 'salon', 'wholesale', 'other'];

const STARTER_CATEGORIES = {
  retail: ['Groceries', 'Drinks', 'Household', 'Personal care'],
  restaurant: ['Starters', 'Mains', 'Sides', 'Drinks', 'Desserts'],
  cafe: ['Coffee', 'Tea', 'Pastries', 'Cold drinks'],
  pharmacy: ['Prescription', 'Over the counter', 'Vitamins', 'Personal care'],
  salon: ['Services', 'Products'],
  wholesale: ['Bulk goods', 'Cartons'],
  other: ['General'],
};

const PALETTE = ['#0b6e4f', '#1d4ed8', '#b45309', '#7c3aed', '#be123c', '#0e7490', '#4d7c0f'];

/**
 * Creates a tenant with its owner, first store, register, tax rate and starter
 * categories (US-101, US-102). Runs on the privileged client because the tenant
 * does not exist yet.
 */
export async function provisionTenant(client, input) {
  const slug = String(input.slug || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(slug)) {
    throw badRequest('Business ID must be 2-41 characters: lowercase letters, numbers and dashes');
  }
  const name = String(input.business_name || '').trim();
  if (!name) throw badRequest('Business name is required');
  const email = String(input.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw badRequest('A valid email is required');
  const password = String(input.password || '');
  if (password.length < 8) throw badRequest('Password must be at least 8 characters');
  const ownerName = String(input.owner_name || '').trim() || email;
  const currency = String(input.currency || 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw badRequest('Currency must be a 3-letter ISO code');
  const timezone = String(input.timezone || 'UTC').trim();
  const businessType = BUSINESS_TYPES.includes(input.business_type) ? input.business_type : 'retail';
  const taxRate = Number(input.tax_rate ?? 0);
  if (!(taxRate >= 0 && taxRate < 100)) throw badRequest('Tax rate must be between 0 and 100 percent');

  const tzOk = (await client.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [timezone])).rowCount > 0;
  if (!tzOk) throw badRequest(`Unknown timezone ${timezone}`);
  // US-1404: pinned to a data region from the start.
  const regionCode = await regionForSignup(client, input.region);
  if ((await client.query('SELECT 1 FROM tenants WHERE slug = $1', [slug])).rowCount) {
    throw conflict('That business ID is already taken');
  }

  // A person may already have a login from another business; reuse it only if
  // they prove it is theirs with the same password.
  let user = (await client.query('SELECT id, password_hash, email_verified_at FROM users WHERE email = $1', [email])).rows[0];
  if (user) {
    if (!(await bcrypt.compare(password, user.password_hash))) {
      throw conflict('An account with that email already exists. Use its password to add another business.');
    }
  } else {
    // Unverified unless the caller (the demo seed) vouches for the address.
    user = (await client.query(
      `INSERT INTO users (email, password_hash, full_name, email_verified_at)
       VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END) RETURNING id, email_verified_at`,
      [email, await bcrypt.hash(password, 10), ownerName, Boolean(input.email_verified)],
    )).rows[0];
  }

  const tenant = (await client.query(
    `INSERT INTO tenants (slug, name, business_type, currency, timezone, address, phone, receipt_header, plan_code,
                          subscription_status, trial_ends_at, setup_completed, created_at, region_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11, now() + interval '14 days'), true, COALESCE($12, now()), $13)
     RETURNING *`,
    [slug, name, businessType, currency, timezone, input.address || '', input.phone || '', input.receipt_header || name,
      input.plan_code || 'starter', input.subscription_status || 'trialing', input.trial_ends_at || null, input.created_at || null, regionCode],
  )).rows[0];

  const member = (await client.query(
    `INSERT INTO memberships (tenant_id, user_id, role, pin_hash) VALUES ($1, $2, 'owner', $3) RETURNING id`,
    [tenant.id, user.id, input.owner_pin ? await bcrypt.hash(String(input.owner_pin), 10) : null],
  )).rows[0];

  const store = (await client.query(
    'INSERT INTO stores (tenant_id, name, address) VALUES ($1, $2, $3) RETURNING id',
    [tenant.id, input.store_name || 'Main store', input.address || ''],
  )).rows[0];
  const register = (await client.query(
    'INSERT INTO registers (tenant_id, store_id, name) VALUES ($1, $2, $3) RETURNING id',
    [tenant.id, store.id, input.register_name || 'Till 1'],
  )).rows[0];
  const tax = (await client.query(
    `INSERT INTO tax_rates (tenant_id, name, rate, inclusive, is_default) VALUES ($1, $2, $3, $4, true) RETURNING id`,
    [tenant.id, input.tax_name || (taxRate ? 'Sales tax' : 'No tax'), taxRate / 100, Boolean(input.tax_inclusive)],
  )).rows[0];

  const cats = input.categories || STARTER_CATEGORIES[businessType];
  for (const [i, cat] of cats.entries()) {
    await client.query('INSERT INTO categories (tenant_id, name, color, sort_order) VALUES ($1, $2, $3, $4)',
      [tenant.id, cat, PALETTE[i % PALETTE.length], i]);
  }

  await client.query(
    `INSERT INTO audit_log (tenant_id, member_id, actor_name, action, entity, entity_id, details, created_at)
     VALUES ($1, $2, $3, 'tenant.created', 'tenant', $6, $4, COALESCE($5, now()))`,
    [tenant.id, member.id, ownerName, { slug, plan: tenant.plan_code }, input.created_at || null, String(tenant.id)],
  );

  return { tenant, userId: user.id, emailVerified: Boolean(user.email_verified_at), memberId: member.id, storeId: store.id, registerId: register.id, taxRateId: tax.id };
}
