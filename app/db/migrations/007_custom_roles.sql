-- US-203: custom roles built from the permission list. A membership either
-- has one of the built-in roles, or role = 'custom' and points at a custom role.

CREATE TABLE roles (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                text NOT NULL,
  description         text NOT NULL DEFAULT '',
  permissions         text[] NOT NULL DEFAULT '{}',
  discount_limit_pct  integer NOT NULL DEFAULT 0 CHECK (discount_limit_pct BETWEEN 0 AND 100),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX roles_tenant_name ON roles (tenant_id, lower(name));

ALTER TABLE roles ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON roles
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE memberships DROP CONSTRAINT memberships_role_check;
-- A custom role cannot be deleted while someone has it.
ALTER TABLE memberships ADD COLUMN role_id uuid REFERENCES roles(id) ON DELETE RESTRICT;
ALTER TABLE memberships ADD CONSTRAINT memberships_role_check CHECK (
  (role IN ('owner', 'manager', 'cashier', 'accountant', 'readonly') AND role_id IS NULL)
  OR (role = 'custom' AND role_id IS NOT NULL));
CREATE INDEX memberships_role_id ON memberships (role_id) WHERE role_id IS NOT NULL;
