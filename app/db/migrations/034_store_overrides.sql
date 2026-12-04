-- US-1402: one central catalog, with per-store overrides of price and
-- availability. Head office decides what stores may change and by how much;
-- every change is kept in an append-only history.

ALTER TABLE tenants
  ADD COLUMN store_overrides text NOT NULL DEFAULT 'price_and_menu' CHECK (store_overrides IN ('off', 'price', 'price_and_menu')),
  ADD COLUMN override_max_pct int CHECK (override_max_pct BETWEEN 0 AND 500);   -- NULL: no limit

CREATE TABLE store_product_overrides (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id    uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id  uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  price_cents bigint CHECK (price_cents >= 0),        -- NULL: the central price
  available   boolean NOT NULL DEFAULT true,          -- false: off the menu in this store
  reason      text NOT NULL DEFAULT '',
  updated_by  uuid REFERENCES memberships(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, product_id)
);
CREATE INDEX store_product_overrides_tenant ON store_product_overrides (tenant_id, store_id);

CREATE TABLE store_override_events (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id       uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id     uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  action         text NOT NULL CHECK (action IN ('set', 'cleared', 'reset')),
  old_price_cents bigint, new_price_cents bigint,
  old_available  boolean, new_available boolean,
  central_price_cents bigint NOT NULL,
  reason         text NOT NULL DEFAULT '',
  actor_id       uuid REFERENCES memberships(id) ON DELETE SET NULL,
  actor_name     text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX store_override_events_product ON store_override_events (tenant_id, product_id, created_at DESC);
CREATE INDEX store_override_events_store ON store_override_events (tenant_id, store_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['store_product_overrides', 'store_override_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    -- US-1401: staff limited to some stores see and change only theirs.
    EXECUTE format('CREATE POLICY store_scope ON %I AS RESTRICTIVE USING (current_store_ids() IS NULL OR store_id = ANY (current_store_ids())) '
                   'WITH CHECK (current_store_ids() IS NULL OR store_id = ANY (current_store_ids()))', t);
  END LOOP;
END $$;

INSERT INTO help_articles (slug, title, summary, contexts, body) VALUES
('store-catalog', 'Store prices and menus', 'One central catalog; each store can change its prices and menu within head office''s rules.', '{store-catalog,products}',
'## The central catalog
Products, names, tax and the normal price are set once, in Products, by head office. Every store sells that catalog unless it overrides it.

## Store overrides
In **Store catalog**, choose a store and press **Override** on a product to:
- set a **store price** (leave it empty to use the central price again)
- take it **off the menu** in that store, so the till no longer shows it

A reason is required, and every change is kept in the **History** tab with who made it, when, and what the central price was at the time.

## Head office rules
Owners decide whether stores may change prices only, prices and the menu, or nothing, and the largest difference from the central price, for example 10%. If the central price later moves so that a store price falls outside the limit, it is flagged with ⚠.

## Which price the till uses
A customer''s price list first, then the store''s own price, then the store''s price list, then the central price.

## Store managers
A manager limited to some stores cannot edit the central catalog; they change prices and the menu for their own stores here. **Reset this store to central** removes every override in one go; the history stays.');
