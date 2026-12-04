-- US-1106: SaaS metrics for the platform team.
--
-- gateway_charges stands in for the payment provider's own records (in a real
-- build: its balance-transactions API). It is written by the provider side,
-- outside our transactions, so comparing it with our paid invoices catches
-- charges we took but did not record, and the reverse.
CREATE TABLE gateway_charges (
  reference     text PRIMARY KEY,
  tenant_id     uuid,          -- no foreign key: this is the provider's record, not ours
  amount_cents  integer NOT NULL,
  description   text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gateway_charges_day ON gateway_charges (created_at);

-- One row per day, computed by a background job from invoices and the
-- subscription lifecycle, so the dashboard is fast and history is kept.
CREATE TABLE saas_metrics_daily (
  day                    date PRIMARY KEY,
  mrr_cents              integer NOT NULL,
  paying_businesses      integer NOT NULL,
  trialing               integer NOT NULL,
  new_subscriptions      integer NOT NULL,
  churned                integer NOT NULL,
  churned_mrr_cents      integer NOT NULL,
  trials_started         integer NOT NULL,
  trials_ended           integer NOT NULL,
  trials_converted       integer NOT NULL,
  collected_cents        integer NOT NULL,
  computed_at            timestamptz NOT NULL DEFAULT now()
);
