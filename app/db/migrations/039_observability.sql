-- US-1303: per-tenant request metrics and error tracking, for the platform
-- team. Platform-only tables: the application role cannot read them.

CREATE TABLE tenant_request_metrics (
  minute       timestamptz NOT NULL,
  tenant_id    uuid REFERENCES tenants(id) ON DELETE CASCADE,   -- NULL: requests before sign-in
  route        text NOT NULL,
  requests     int NOT NULL DEFAULT 0,
  errors_5xx   int NOT NULL DEFAULT 0,
  errors_4xx   int NOT NULL DEFAULT 0,
  total_ms     double precision NOT NULL DEFAULT 0,
  max_ms       double precision NOT NULL DEFAULT 0,
  -- counts per latency bucket, upper bounds in ms: 25, 50, 100, 250, 500, 1000, 2500, 5000, +inf
  buckets      int[] NOT NULL DEFAULT '{0,0,0,0,0,0,0,0,0}'
);
CREATE UNIQUE INDEX tenant_request_metrics_key ON tenant_request_metrics (minute, coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'), route);
CREATE INDEX tenant_request_metrics_tenant ON tenant_request_metrics (tenant_id, minute DESC);

CREATE TABLE error_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid REFERENCES tenants(id) ON DELETE CASCADE,
  member_id    uuid,
  request_id   text NOT NULL,
  method       text NOT NULL,
  route        text NOT NULL,
  status       int NOT NULL,
  fingerprint  text NOT NULL,
  message      text NOT NULL,
  stack        text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX error_events_tenant ON error_events (tenant_id, created_at DESC);
CREATE INDEX error_events_fingerprint ON error_events (fingerprint, created_at DESC);
