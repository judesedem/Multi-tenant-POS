-- US-1003: a daily sales journal per store, mapped to the business's chart of
-- accounts and posted to its accounting software. Posting is idempotent:
-- each journal has a stable reference that the ledger deduplicates on, and
-- every posting is recorded here. If a day changes after it was posted (an
-- offline sale arriving late), only the difference is posted, as a correction.

CREATE TABLE accounting_settings (
  tenant_id     uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  provider      text CHECK (provider IN ('xero', 'quickbooks')),
  external_org  text NOT NULL DEFAULT '',
  connected_at  timestamptz,
  auto_post     boolean NOT NULL DEFAULT false,
  accounts      jsonb NOT NULL DEFAULT '{}',   -- key -> { code, name }
  category_accounts jsonb NOT NULL DEFAULT '{}',  -- category id -> { code, name } (revenue by category)
  posting_hour  integer NOT NULL DEFAULT 2 CHECK (posting_hour BETWEEN 0 AND 23),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE journal_postings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id       uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  business_date  date NOT NULL,
  seq            integer NOT NULL DEFAULT 0,      -- 0 = the day's journal, 1.. = corrections
  reference      text NOT NULL,
  provider       text NOT NULL,
  status         text NOT NULL CHECK (status IN ('posting', 'posted', 'failed')),
  lines          jsonb NOT NULL,                  -- what this posting sent
  cumulative     jsonb NOT NULL,                  -- the day's full journal after this posting
  total_cents    bigint NOT NULL,
  external_id    text,
  error          text NOT NULL DEFAULT '',
  attempts       integer NOT NULL DEFAULT 0,
  posted_by      uuid REFERENCES memberships(id),  -- null when posted automatically
  created_at     timestamptz NOT NULL DEFAULT now(),
  posted_at      timestamptz,
  UNIQUE (tenant_id, store_id, business_date, seq),
  UNIQUE (tenant_id, provider, reference)
);
CREATE INDEX journal_postings_day ON journal_postings (tenant_id, business_date DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accounting_settings', 'journal_postings'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;
