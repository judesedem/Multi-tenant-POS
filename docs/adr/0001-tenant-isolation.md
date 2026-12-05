# ADR 0001: Tenant isolation with a shared schema and PostgreSQL row-level security

- **Status:** Accepted
- **Backlog:** TE-01 (decides how US-103 is built)
- **Decision date:** at the start of the build. The implementation dates from migration `001_init.sql`.
- **Recorded:** 2026-12-05

## Context

TillCloud is multi-tenant: every business (tenant) shares one deployment. Leaking one business's sales, customers or staff to another is the worst failure the product can have. The isolation model also drives:
- **Cost per tenant.** Most tenants are small shops with one to three tills, on low-priced plans.
- **Migrations.** One schema change per release must reach every tenant, with no downtime (US-905).
- **Cross-tenant features.** One login can belong to several businesses (an accountant working for several shops). The platform console, metrics and billing look across tenants.
- **Enterprise sales.** Larger customers ask where their data lives (US-1404) and how it is separated.

## Options considered

| | A. Shared schema + row-level security (RLS) | B. Schema per tenant | C. Database per tenant |
|---|---|---|---|
| Isolation enforced by | The database, per row, on every query | Search path, per connection | Separate database and credentials |
| Cost of an extra small tenant | A few rows | A schema: about 80 tables, indexes and catalogue entries | A database, its connections and its backups |
| Migrations | Once | Once per tenant, which is slow and can fail half-way | Once per tenant, plus orchestration |
| Connection pooling | One pool | Pool per schema, or `SET search_path` on every checkout | Pool per database |
| Cross-tenant queries (platform, metrics, one login in several businesses) | Plain SQL through the privileged role | `UNION` over schemas | Fan-out over databases |
| Risk if application code forgets a filter | None: RLS still filters | A wrong `search_path` exposes a whole tenant | Low |
| Noisy neighbour | Shared resources, so needs limits (TE-04) | Shared | Separate |

## Decision

**Option A: one schema, a `tenant_id` column on every tenant-owned table, and PostgreSQL row-level security enforced through role separation.**

1. **Two roles.**
   - `pos_owner` owns the tables and bypasses RLS. It is used only for sign-up, login, migrations, seeding, background jobs that must see every tenant, and the platform console (`adminPool`).
   - Every request made by a business user runs as `pos_app` (`appPool`). That role does not own the tables, so RLS always applies to it.
2. **Tenant context per transaction.**
   - `withTenant(tenantId, fn)` in `app/src/db.js` opens a transaction and sets `app.tenant_id`. Store scope (`app.store_ids`) is set with `set_config(..., true)` and is transaction-local, so a pooled connection never carries one tenant's context into the next request.
   - The tenant id comes from the verified session token, never from the request body.
3. **Policies.** Every tenant-owned table has `tenant_isolation`: `USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())`.
   - Without a tenant context, `current_tenant_id()` is NULL, so `pos_app` sees nothing.
   - Staff limited to some stores get an extra restrictive `store_scope` policy (US-1401).
4. **Tables `pos_app` may not touch.** Tenant-keyed tables that only the platform uses are not given policies; the app role's privileges on them are revoked instead (`migrate.js`). Examples: sessions, metrics, error events, gateway charges, feature-flag overrides.
5. **Append-only tables.** Triggers or revoked `UPDATE`/`DELETE` make the audit log, stock movements and similar tables append-only for `pos_app`.
6. **Guard test.** `app/test/api.test.js` fails if any table with a `tenant_id` column is readable by `pos_app` without RLS and a policy. A new table cannot skip isolation by accident.

## Consequences

- **Good**
  - A forgotten `WHERE tenant_id = ...` in application code cannot leak data. Writing another tenant's row fails with an RLS violation, and reading it returns nothing. Tests: "RLS: writing a row for another tenant is rejected" and "...updating another tenant's rows silently affects nothing".
  - One migration run per release, and one connection pool.
  - A small tenant costs only its rows.
  - Cross-tenant features (one login, several businesses; platform metrics) are ordinary queries through the privileged role, kept in a few audited places.
- **Costs and risks**
  - Code that uses `adminPool` bypasses isolation. Its use is limited to the places listed above and reviewed. Semgrep rules (US-1206) block SQL built from request data.
  - Every tenant-owned query needs an index that starts with `tenant_id` to stay fast.
  - Tenants share CPU, memory and connections. Per-tenant rate and concurrency limits (TE-04) and per-tenant monitoring (US-1303) keep a busy tenant from slowing the others.
  - A single tenant cannot be restored alone from a physical backup. Per-tenant logical backups (US-1404) and point-in-time restore into a scratch database (US-1203) cover this.
- **When to revisit**
  - An enterprise customer contractually needs a dedicated database. Option C can then be offered as a separate deployment with the same code: data-region deployments (US-1404) already work this way.
  - A single tenant grows large enough that its load cannot be contained by limits.
