-- TillCloud POS: initial schema.
-- Multi-tenancy model: shared schema, every tenant-owned row carries tenant_id,
-- and PostgreSQL row-level security (RLS) restricts the application role
-- (pos_app) to rows whose tenant_id matches the per-transaction setting
-- app.tenant_id. See docs/product-backlog.md, US-103 / TE-01.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Returns the tenant bound to the current transaction, or NULL if none.
CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

-- ---------------------------------------------------------------- global tables

CREATE TABLE plans (
  code           text PRIMARY KEY,
  name           text NOT NULL,
  price_cents    integer NOT NULL,
  max_stores     integer NOT NULL,
  max_registers  integer NOT NULL,
  max_users      integer NOT NULL,
  sort_order     integer NOT NULL DEFAULT 0
);

INSERT INTO plans (code, name, price_cents, max_stores, max_registers, max_users, sort_order) VALUES
  ('starter',    'Starter',    2900,  1,  2,   5, 1),
  ('growth',     'Growth',     7900,  3,  10, 25, 2),
  ('enterprise', 'Enterprise', 24900, 50, 200, 500, 3);

CREATE TABLE users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email              text NOT NULL UNIQUE,
  password_hash      text NOT NULL,
  full_name          text NOT NULL,
  is_platform_admin  boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- tenants

CREATE TABLE tenants (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                 text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,40}$'),
  name                 text NOT NULL,
  business_type        text NOT NULL DEFAULT 'retail',
  currency             char(3) NOT NULL DEFAULT 'USD',
  timezone             text NOT NULL DEFAULT 'UTC',
  address              text NOT NULL DEFAULT '',
  phone                text NOT NULL DEFAULT '',
  receipt_header       text NOT NULL DEFAULT '',
  receipt_footer       text NOT NULL DEFAULT 'Thank you for your purchase!',
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  plan_code            text NOT NULL DEFAULT 'starter' REFERENCES plans(code),
  subscription_status  text NOT NULL DEFAULT 'trialing' CHECK (subscription_status IN ('trialing', 'active', 'past_due', 'canceled')),
  trial_ends_at        timestamptz NOT NULL DEFAULT now() + interval '14 days',
  receipt_seq          integer NOT NULL DEFAULT 0,
  setup_completed      boolean NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner', 'manager', 'cashier', 'accountant', 'readonly')),
  pin_hash    text,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id)
);

CREATE TABLE stores (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  address     text NOT NULL DEFAULT '',
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE registers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id    uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  name        text NOT NULL,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tax_rates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  rate        numeric(6,4) NOT NULL CHECK (rate >= 0 AND rate < 1),
  inclusive   boolean NOT NULL DEFAULT false,
  is_default  boolean NOT NULL DEFAULT false
);

CREATE TABLE categories (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  color       text NOT NULL DEFAULT '#0b6e4f',
  sort_order  integer NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, name)
);

CREATE TABLE products (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  category_id   uuid REFERENCES categories(id) ON DELETE SET NULL,
  tax_rate_id   uuid REFERENCES tax_rates(id) ON DELETE SET NULL,
  parent_id     uuid REFERENCES products(id) ON DELETE CASCADE,
  name          text NOT NULL,
  variant_name  text NOT NULL DEFAULT '',
  sku           text NOT NULL,
  barcode       text,
  price_cents   integer NOT NULL CHECK (price_cents >= 0),
  cost_cents    integer NOT NULL DEFAULT 0 CHECK (cost_cents >= 0),
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, sku)
);
CREATE UNIQUE INDEX products_tenant_barcode ON products (tenant_id, barcode) WHERE barcode IS NOT NULL AND barcode <> '';

CREATE TABLE shifts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  register_id          uuid NOT NULL REFERENCES registers(id),
  opened_by            uuid NOT NULL REFERENCES memberships(id),
  opening_float_cents  integer NOT NULL CHECK (opening_float_cents >= 0),
  opened_at            timestamptz NOT NULL DEFAULT now(),
  closed_by            uuid REFERENCES memberships(id),
  closed_at            timestamptz,
  expected_cash_cents  integer,
  counted_cash_cents   integer,
  notes                text NOT NULL DEFAULT ''
);
-- At most one open shift per register.
CREATE UNIQUE INDEX shifts_one_open_per_register ON shifts (register_id) WHERE closed_at IS NULL;

CREATE TABLE sales (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id          uuid NOT NULL REFERENCES stores(id),
  register_id       uuid NOT NULL REFERENCES registers(id),
  shift_id          uuid REFERENCES shifts(id),
  cashier_id        uuid NOT NULL REFERENCES memberships(id),
  approved_by       uuid REFERENCES memberships(id),
  kind              text NOT NULL DEFAULT 'sale' CHECK (kind IN ('sale', 'refund')),
  original_sale_id  uuid REFERENCES sales(id),
  receipt_no        text NOT NULL,
  idempotency_key   text NOT NULL,
  subtotal_cents    integer NOT NULL,
  discount_cents    integer NOT NULL,
  tax_cents         integer NOT NULL,
  total_cents       integer NOT NULL,
  customer_email    text,
  note              text NOT NULL DEFAULT '',
  offline           boolean NOT NULL DEFAULT false,
  sold_at           timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, receipt_no)
);
CREATE INDEX sales_tenant_sold_at ON sales (tenant_id, sold_at);

CREATE TABLE sale_lines (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sale_id           uuid NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  product_id        uuid REFERENCES products(id),
  original_line_id  uuid REFERENCES sale_lines(id),
  name              text NOT NULL,
  sku               text NOT NULL,
  category_name     text NOT NULL DEFAULT '',
  qty               integer NOT NULL,
  unit_price_cents  integer NOT NULL,
  unit_cost_cents   integer NOT NULL DEFAULT 0,
  discount_cents    integer NOT NULL,
  tax_name          text NOT NULL DEFAULT '',
  tax_rate          numeric(6,4) NOT NULL DEFAULT 0,
  tax_inclusive     boolean NOT NULL DEFAULT false,
  tax_cents         integer NOT NULL,
  total_cents       integer NOT NULL
);
CREATE INDEX sale_lines_sale ON sale_lines (sale_id);

CREATE TABLE payments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sale_id       uuid NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  method        text NOT NULL CHECK (method IN ('cash', 'card', 'mobile_money', 'other')),
  amount_cents  integer NOT NULL,
  change_cents  integer NOT NULL DEFAULT 0,
  reference     text NOT NULL DEFAULT ''
);
CREATE INDEX payments_sale ON payments (sale_id);

CREATE TABLE cash_movements (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shift_id      uuid NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  type          text NOT NULL CHECK (type IN ('paid_out', 'cash_drop', 'pay_in')),
  amount_cents  integer NOT NULL CHECK (amount_cents > 0),
  reason        text NOT NULL,
  created_by    uuid NOT NULL REFERENCES memberships(id),
  approved_by   uuid REFERENCES memberships(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE held_baskets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  register_id  uuid NOT NULL REFERENCES registers(id) ON DELETE CASCADE,
  cashier_id   uuid NOT NULL REFERENCES memberships(id),
  label        text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscription_invoices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan_code     text NOT NULL REFERENCES plans(code),
  amount_cents  integer NOT NULL,
  status        text NOT NULL DEFAULT 'paid',
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  reference     text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_id   uuid REFERENCES memberships(id),
  actor_name  text NOT NULL DEFAULT '',
  action      text NOT NULL,
  entity      text NOT NULL DEFAULT '',
  entity_id   text NOT NULL DEFAULT '',
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_tenant_created ON audit_log (tenant_id, created_at DESC);

-- ---------------------------------------------------------------- row-level security

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING (id = current_tenant_id()) WITH CHECK (id = current_tenant_id());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'memberships', 'stores', 'registers', 'tax_rates', 'categories', 'products',
    'shifts', 'sales', 'sale_lines', 'payments', 'cash_movements', 'held_baskets',
    'subscription_invoices', 'audit_log'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())',
      t);
  END LOOP;
END $$;

-- Users are global (one login can belong to several tenants), so the
-- application role may only see users who are members of the bound tenant.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_in_current_tenant ON users FOR SELECT
  USING (EXISTS (SELECT 1 FROM memberships m
                 WHERE m.user_id = users.id AND m.tenant_id = current_tenant_id()));

-- The audit log is append-only for the application role.
CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW WHEN (current_user = 'pos_app') EXECUTE FUNCTION audit_log_immutable();
