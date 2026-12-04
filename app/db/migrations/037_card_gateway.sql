-- US-502: card payments through a payment gateway (Stripe-style card-present
-- terminals). A register with a paired terminal takes cards only through a
-- payment intent the gateway has approved; a declined or unfinished payment
-- never becomes a sale. US-1204: only gateway tokens, brand and last four
-- digits are kept; never card numbers.

CREATE TABLE card_terminals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  register_id   uuid NOT NULL UNIQUE REFERENCES registers(id) ON DELETE CASCADE,
  store_id      uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  gateway       text NOT NULL DEFAULT 'stripe',
  terminal_ref  text NOT NULL UNIQUE,              -- the gateway's reader id, e.g. tmr_…
  label         text NOT NULL,
  device_type   text NOT NULL DEFAULT 'bbpos_wisepos_e',
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE card_payment_intents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id        uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  register_id     uuid NOT NULL REFERENCES registers(id) ON DELETE CASCADE,
  terminal_id     uuid NOT NULL REFERENCES card_terminals(id) ON DELETE CASCADE,
  gateway_ref     text NOT NULL UNIQUE,              -- pi_…
  amount_cents    bigint NOT NULL CHECK (amount_cents > 0),
  currency        text NOT NULL,
  status          text NOT NULL CHECK (status IN ('processing', 'succeeded', 'failed', 'canceled', 'refunded')),
  card_brand      text NOT NULL DEFAULT '',
  card_last4      text NOT NULL DEFAULT '' CHECK (card_last4 ~ '^([0-9]{4})?$'),
  payment_method  text NOT NULL DEFAULT '',          -- gateway token (pm_…), never a card number
  failure_reason  text NOT NULL DEFAULT '',
  sale_id         uuid REFERENCES sales(id) ON DELETE SET NULL,
  created_by      uuid REFERENCES memberships(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX card_payment_intents_register ON card_payment_intents (tenant_id, register_id, created_at DESC);
CREATE INDEX card_payment_intents_open ON card_payment_intents (status, created_at) WHERE sale_id IS NULL;

ALTER TABLE payments ADD COLUMN intent_id uuid REFERENCES card_payment_intents(id) ON DELETE SET NULL,
                     ADD COLUMN card_brand text NOT NULL DEFAULT '',
                     ADD COLUMN card_last4 text NOT NULL DEFAULT '';
CREATE UNIQUE INDEX payments_intent ON payments (intent_id) WHERE intent_id IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['card_terminals', 'card_payment_intents'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('CREATE POLICY store_scope ON %I AS RESTRICTIVE USING (current_store_ids() IS NULL OR store_id = ANY (current_store_ids())) '
                   'WITH CHECK (current_store_ids() IS NULL OR store_id = ANY (current_store_ids()))', t);
  END LOOP;
END $$;
