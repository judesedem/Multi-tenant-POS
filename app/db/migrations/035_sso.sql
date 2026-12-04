-- US-1403: single sign-on with the business's identity provider (OpenID
-- Connect). Staff are created on first sign-in (just-in-time) and their role
-- follows their groups at the identity provider.

CREATE TABLE sso_connections (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  name               text NOT NULL DEFAULT 'Single sign-on',
  issuer             text NOT NULL,
  client_id          text NOT NULL,
  client_secret_enc  text NOT NULL DEFAULT '',
  authorization_endpoint text NOT NULL DEFAULT '',
  token_endpoint     text NOT NULL DEFAULT '',
  jwks_uri           text NOT NULL DEFAULT '',
  email_domains      text[] NOT NULL DEFAULT '{}',
  groups_claim       text NOT NULL DEFAULT 'groups',
  -- [{ "group": "pos-managers", "role": "manager" } | { "group": "...", "role_id": "<custom role>" }], first match wins
  role_mappings      jsonb NOT NULL DEFAULT '[]',
  default_role       text,                -- role for people in none of the groups; NULL refuses them
  jit_enabled        boolean NOT NULL DEFAULT true,
  sync_roles         boolean NOT NULL DEFAULT true,     -- update the role from the groups on every sign-in
  enforce            boolean NOT NULL DEFAULT false,    -- staff on these domains cannot use a password (owners can)
  enabled            boolean NOT NULL DEFAULT false,
  last_login_at      timestamptz,
  last_error         text NOT NULL DEFAULT '',
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sso_connections_domains ON sso_connections USING gin (email_domains);   -- a domain belongs to one business: checked on save
ALTER TABLE sso_connections ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sso_connections USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- One row per sign-in attempt: state and nonce for the redirect, then a
-- one-time code the app exchanges for its session.
CREATE TABLE sso_logins (
  state          text PRIMARY KEY,
  connection_id  uuid NOT NULL REFERENCES sso_connections(id) ON DELETE CASCADE,
  nonce          text NOT NULL,
  code_verifier  text NOT NULL,
  exchange_code  text UNIQUE,
  session_token  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz,
  used_at        timestamptz
);

ALTER TABLE memberships ADD COLUMN sso_subject text;     -- the identity provider's id for the person

ALTER TABLE sessions DROP CONSTRAINT sessions_method_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_method_check CHECK (method IN ('password', 'pin', 'email_link', 'impersonation', 'sso'));

INSERT INTO feature_flags (key, description, default_enabled, plan_codes) VALUES
  ('sso', 'Single sign-on with the business''s identity provider (OpenID Connect)', false, '{enterprise}');

INSERT INTO help_articles (slug, title, summary, contexts, body) VALUES
('sso', 'Single sign-on', 'Let staff sign in with your company identity provider; accounts and roles follow its groups.', '{settings,staff}',
'## What it does
Staff sign in with your identity provider (Microsoft Entra ID, Okta, Google Workspace, Auth0 or any OpenID Connect provider) instead of a TillCloud password.

## Setting it up
1. In your identity provider, create an OpenID Connect web application. Use the **redirect URI** shown in Settings → Single sign-on.
2. Copy the **issuer**, **client ID** and **client secret** into TillCloud and press **Discover** to fill in the endpoints.
3. List your **email domains**, for example `mycompany.com`.
4. Map **groups** to roles, for example `pos-managers` → Manager. The first matching group wins. Include the groups claim in the ID token.
5. Press **Test sign-in**, then switch the connection on.

## New staff
With **create accounts on first sign-in** on, anyone on your domains with a mapped group gets a TillCloud account the first time they sign in. People in none of the groups are refused unless you set a default role.

## Requiring SSO
With **require single sign-on** on, staff on your domains can no longer use a password. Owners keep their password so you cannot lock yourself out.

## Roles
With **update roles at every sign-in** on, a person moved to another group in your identity provider gets the new role at their next sign-in. Owners are never changed by single sign-on. Till PINs keep working for quick switching.');
