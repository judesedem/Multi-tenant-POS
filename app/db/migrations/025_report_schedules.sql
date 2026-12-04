-- US-805: report emails on a schedule. Each schedule belongs to one staff
-- member (who receives it), runs at a local hour on a daily, weekly or
-- monthly basis in the business's time zone, and can be stopped from a link
-- in every email.

CREATE TABLE report_schedules (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_id          uuid NOT NULL REFERENCES memberships(id) ON DELETE CASCADE,
  report             text NOT NULL CHECK (report IN ('sales_by_day', 'sales_by_product', 'sales_by_category', 'sales_by_store',
                                                     'sales_by_cashier', 'sales_by_payment', 'tax')),
  frequency          text NOT NULL CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  weekday            integer CHECK (weekday BETWEEN 1 AND 7),        -- ISO: 1 = Monday, for weekly
  day_of_month       integer CHECK (day_of_month BETWEEN 1 AND 28),  -- for monthly
  hour               integer NOT NULL DEFAULT 7 CHECK (hour BETWEEN 0 AND 23),
  format             text NOT NULL DEFAULT 'pdf' CHECK (format IN ('pdf', 'csv')),
  store_id           uuid REFERENCES stores(id) ON DELETE CASCADE,  -- NULL: all stores
  active             boolean NOT NULL DEFAULT true,
  unsubscribe_token  text NOT NULL UNIQUE,
  next_run_at        timestamptz NOT NULL,
  last_sent_at       timestamptz,
  last_error         text NOT NULL DEFAULT '',
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (frequency <> 'weekly' OR weekday IS NOT NULL),
  CHECK (frequency <> 'monthly' OR day_of_month IS NOT NULL)
);
CREATE INDEX report_schedules_due ON report_schedules (next_run_at) WHERE active;
ALTER TABLE report_schedules ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON report_schedules
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- The first run strictly after `after`, at `hour` local time in `tz`.
CREATE FUNCTION next_report_run(freq text, wday integer, mday integer, hr integer, tz text, after timestamptz)
RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
DECLARE
  local_now timestamp := after AT TIME ZONE tz;
  d date := local_now::date;
  cand timestamp;
BEGIN
  FOR i IN 0..400 LOOP
    cand := d + make_interval(hours => hr);
    IF cand > local_now AND (freq = 'daily'
        OR (freq = 'weekly' AND extract(isodow FROM d) = wday)
        OR (freq = 'monthly' AND extract(day FROM d) = mday)) THEN
      RETURN cand AT TIME ZONE tz;
    END IF;
    d := d + 1;
  END LOOP;
  RAISE EXCEPTION 'no next run found';
END $$;
