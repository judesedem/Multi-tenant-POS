-- US-705: email and SMS campaigns to a segment of customers (by last visit
-- and spend). Only customers who have consented are messaged; consent is
-- checked again at the moment each message goes out. Every message is kept
-- with its delivery status, so the campaign's statistics are counted, not
-- estimated.

CREATE TABLE campaigns (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  channel       text NOT NULL CHECK (channel IN ('email', 'sms')),
  subject       text NOT NULL DEFAULT '',
  body          text NOT NULL,
  segment       jsonb NOT NULL DEFAULT '{}',
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'cancelled')),
  created_by    uuid REFERENCES memberships(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  sent_by       uuid REFERENCES memberships(id),
  sent_at       timestamptz,          -- when sending started, or is due to start if scheduled
  finished_at   timestamptz
);
CREATE INDEX campaigns_tenant ON campaigns (tenant_id, created_at DESC);

CREATE TABLE campaign_messages (
  id                 bigserial PRIMARY KEY,
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  campaign_id        uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  customer_id        uuid REFERENCES customers(id) ON DELETE SET NULL,
  address            text NOT NULL,
  status             text NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued', 'sent', 'delivered', 'failed', 'bounced', 'skipped')),
  error              text NOT NULL DEFAULT '',
  provider_ref       text,
  unsubscribe_token  text NOT NULL UNIQUE,
  attempts           integer NOT NULL DEFAULT 0,
  sent_at            timestamptz,
  delivered_at       timestamptz,
  clicked_at         timestamptz,
  unsubscribed_at    timestamptz,
  UNIQUE (campaign_id, customer_id)
);
CREATE INDEX campaign_messages_queue ON campaign_messages (status, id) WHERE status = 'queued';
CREATE INDEX campaign_messages_ref ON campaign_messages (provider_ref) WHERE provider_ref IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['campaigns', 'campaign_messages'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;

-- Opting out from a link in a campaign message is recorded like any other withdrawal.
ALTER TABLE customer_consent_events DROP CONSTRAINT customer_consent_events_source_check;
ALTER TABLE customer_consent_events ADD CONSTRAINT customer_consent_events_source_check
  CHECK (source IN ('till', 'back_office', 'customer_request', 'import', 'unsubscribe_link'));
