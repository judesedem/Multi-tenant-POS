# TillCloud POS: flow and failure analysis

- **Date:** 2026-12-06
- **Scope:** the till's checkout path (online and offline), the request pipeline, the database pools and the background jobs. Code references are to `dev` at `a5a1aea`.
- **Status:** F1 to F11 are implemented, and the application-level part of F12. Database failover and shared rate limits (F12) remain infrastructure work. See the [implementation log](#implementation-log).

The marks **F1** to **F12** in the diagrams match the [failure points](#failure-points-and-fixes) table.

## 1. Request pipeline and checkout

```mermaid
flowchart TD
    subgraph Device["Till (browser)"]
        A[Cashier rings up a basket] --> B{"api('/sales', POST)<br/>public/js/api.js"}
        B -->|network error after 3 tries| OQ[Write the sale to the IndexedDB outbox<br/>receipt shows OFFLINE-xxxx]
        B -->|"5xx · 429 · 503 · hang<br/>(F3)"| ERR[Error toast, or spinner never ends<br/>the sale is NOT queued]
        B -->|201 / 200| RC[Receipt and drawer]
        OQ --> SY[Sync loop, one tab per device<br/>oldest first, backoff 2 s to 5 min]
        SY -->|retry: network, 401, 408, 429, 5xx| SY
        SY -->|"other 4xx: 402 trial ended, 409 shift closed<br/>(F7, F8)"| PK[Parked in 'failed' for a manager]
    end

    subgraph Edge["nginx (blue/green)"]
        N[TLS, then the live colour]
    end

    subgraph App["Node app: src/server.js"]
        M1[requestMetrics, trackInFlight] --> M2[refuseCardNumbers]
        M2 --> M3["authenticate<br/>session lookup on adminPool (F1, F2)"]
        M3 --> M4[tenantRateLimit<br/>per instance: tokens + concurrency]
        M4 --> M5["idempotency<br/>2-3 queries on adminPool (F2)"]
        M5 --> H[POST /api/sales handler]
    end

    subgraph DBTX["One transaction on appPool, tenant bound by RLS"]
        H --> T1[Replay check on sales.idempotency_key]
        T1 --> T2[Register and open shift]
        T2 --> T3[Lock customer row, then table order]
        T3 --> T4[Price: price lists, store overrides, offline price kept]
        T4 --> T5[Discount over limit, so manager PIN]
        T5 --> T6["UPDATE tenants SET receipt_seq<br/>locks the business's tenant row (F6)"]
        T6 --> T7[INSERT sale, lines, points]
        T7 --> T8[Payments: claim the momo request or card intent]
        T8 --> T9["moveStock per product, in basket order (F9)"]
        T9 --> T10[Ledger trigger, audit, webhook event queued]
        T10 --> CM[(COMMIT)]
    end

    CM --> P1["capturePending for offline cards<br/>awaited before the response (F5)"]
    P1 --> R[loadSale, then 201]

    B --> N --> M1
    SY --> N
    R --> B

    PG[(PostgreSQL 16<br/>adminPool max 10 · appPool max 20)]
    M3 -.-> PG
    M5 -.-> PG
    DBTX -.-> PG
```

## 2. Background jobs

Every app instance starts every job with `setInterval` (`src/server.js`, lines 215-255). During a blue/green release both colours run them. Nothing stops a run from starting while the previous run is still going.

```mermaid
flowchart LR
    subgraph Timers["setInterval in EVERY instance (F4)"]
        J1[deliverDue webhooks · 5 s]
        J2[deliverCampaigns · 15 s]
        J3[reconcilePending momo · 30 s]
        J4[capturePending cards · 30 s]
        J5[refundOrphans cards · 5 min]
        J6[syncAllShops · 5 min]
        J7[renew + dunning + metrics · 1 h]
        J8[runBackups · autoPost · domains · purge · 1 h]
    end

    J1 -->|"BEGIN on adminPool, lock 50 rows,<br/>50 sequential HTTP POSTs at 10 s each<br/>(F1)"| EXT1[Merchant webhook URLs]
    J4 -->|"capture inside the transaction<br/>(F5)"| EXT2[Card acquirer]
    J3 -->|"getStatus per row inside the transaction"| EXT3[MoMo provider]
    J5 -->|"refund, then UPDATE, without a claim<br/>(F4, F10)"| EXT2
    J7 -->|"locks every due tenants row,<br/>charges each in turn (F6)"| EXT4[Billing gateway]

    J1 & J3 & J4 & J7 --> AP[(adminPool, 10 connections<br/>also used by authenticate and idempotency)]
```

## 3. Cascade: one slow endpoint stops every business

This is the most serious problem. It crosses tenant boundaries, and the TE-04 noisy-neighbour limits do not stop it.

```mermaid
sequenceDiagram
    participant Shop as Busy shop (webhook endpoint down)
    participant Job as deliverDue (every 5 s)
    participant AP as adminPool (10)
    participant Any as Any till, any business
    Shop->>Job: about 3 deliveries a second queue up (sale.created + stock.changed)
    loop every 5 s
        Job->>AP: take a connection and BEGIN, lock up to 50 rows
        Job->>Shop: POST, waits 10 s for the timeout, then the next one
        Note over Job,AP: a run holds its connection for up to 500 s
    end
    Note over AP: after about 50 s, all 10 connections are held by webhook runs
    Any->>AP: authenticate: session lookup
    Note over Any,AP: pool.connect() waits forever (no connectionTimeoutMillis)
    Any--xAny: the checkout spinner never ends, and the till does not fall back to offline (F3)
```

## Failure points and fixes

Severity reflects how much trading or money is at stake, and how likely the failure is.

| # | Severity | Failure point | Where | What happens | Fix |
|---|---|---|---|---|---|
| **F1** | Critical | Webhook delivery holds a database transaction across outbound HTTP | `src/webhooks.js` `deliverDue` | One merchant's slow or dead endpoint pins up to 10 s × 50 rows per run. A new run starts every 5 s, so overlapping runs fill the 10-connection `adminPool`. See section 3. | **Claim, then commit, then send.** In a short transaction, run `UPDATE webhook_deliveries SET status='sending', lease_until=now()+'2 min' … FOR UPDATE SKIP LOCKED RETURNING`. Send with no transaction open, and record each result in its own short statement. Expired leases go back to `pending`. Send with bounded concurrency (for example 10 at a time), give DNS lookups a timeout, and cap each run's total time. |
| **F2** | Critical | Auth, idempotency, rate-limit plan lookups and background jobs all share one small privileged pool that has no timeouts | `src/db.js`, `src/auth.js`, `src/idempotency.js` | When the pool is full, every authenticated request on the platform waits with no limit. Nothing sets `connectionTimeoutMillis`, `statement_timeout` or `idle_in_transaction_session_timeout`. There is no `pool.on('error')` handler, so if the database restarts, an error on an idle client crashes the process. | (a) Split the pools: `requestPool` for auth and idempotency (sized like `appPool`), and a separate small `jobPool` so jobs can never starve requests. (b) Set `connectionTimeoutMillis: 5000`. A request that cannot get a connection then returns 503 quickly and doesn't hang. (c) Set role-level `statement_timeout` (for example 15 s for `pos_app`) and `idle_in_transaction_session_timeout` (30 s). (d) Add `pool.on('error', log)` on every pool. |
| **F3** | High | The till only falls back to offline on a pure network error | `public/js/views/pos.js` ~L818, `public/js/api.js` | If the server is reachable but unhealthy (502/503 during a deploy or outage, 500 from the database, 429, or a request that never returns), the cashier gets an error or an endless spinner and can't take money. `fetch` has no timeout. | Put `AbortSignal.timeout(8000)` on the sale POST. Treat a timeout, 5xx and 429 like `err.network` and queue the sale. This is safe because the payload already carries `idempotency_key`: if the server committed the first attempt, the sync replays it and doesn't create a second sale. Keep card-terminal intents online-only, as now. |
| **F4** | High | Background jobs run in every instance and can overlap themselves | `src/server.js` timers | During blue/green both colours run every job. `refundOrphans`, `reconcilePending`, `runBackups`, `syncAllShops` and `runDomainJobs` take no lock, so work is done twice: refunds, backups, e-commerce stock pushes. The 5 s and 15 s jobs pile up when one run is slow. | Wrap each timer in `runJob(name, fn)`. It skips the tick if the previous run is still going in this process, and takes `pg_try_advisory_lock(hashtext(name))` on `jobPool` so only one instance runs a singleton job. Jobs that already use `SKIP LOCKED` keep their parallelism but still get the overlap guard. Stop all timers when `drain()` starts. |
| **F5** | High | Card capture calls the acquirer inside an open transaction, with no idempotency key | `src/acquirer.js` `capturePending` | If the commit fails after a successful capture (a crash, the statement timeout from F2, a lost connection), the payment stays `pending` and is **charged again** on the next run. Checkout also awaits the capture before responding, so a slow acquirer delays offline sync. | Claim the payment (`capture_status='capturing'`, with a lease) and commit. Call the acquirer with `Idempotency-Key: payment:<id>`, then record the result. Leases that expire are retried with the same key. Do the capture after the response, without awaiting it. The same pattern applies to `reconcilePending` (momo). |
| **F6** | High | The business's `tenants` row is a hot lock taken by every sale and held across payment-provider calls | `sales.js` `nextReceiptNo`; `billing.js` `changePlan`, `renewSubscriptions` | Every checkout runs `UPDATE tenants`, so all of a business's sales queue behind one row lock. `changePlan` holds `FOR UPDATE` on that row while it calls `gateway.charge`. The hourly renewal locks **every** due business's row in one transaction and charges them in turn. During those calls, every till in those businesses blocks. | Move the receipt counter into its own table (`receipt_counters(tenant_id, seq)`, or one per register with a register prefix), so checkout never locks `tenants`. In billing, charge **outside** the row lock: create a pending invoice and commit, charge with the invoice id as the idempotency key, then apply the result in a short transaction. Renew one business per transaction. |
| **F7** | Medium | Offline sales are refused when the trial or subscription ended while the till was offline | `sales.js` L45 `subscriptionOk` check | The goods have already gone and the money was taken, but the sale is parked as `failed` (402) and is missing from reports, stock and the ledger until a manager acts. Kofi's demo tenant is 6 days from this. | When `b.offline` is set and `sold_at` is before the moment the subscription lapsed, record the sale. Keep refusing new online sales. |
| **F8** | Medium | Offline sales are refused when the shift was closed before they synced | `sales.js` `openShift` (ADR 0002, rule 7) | A manager closes the drawer from the back office while a till is still offline. Every queued sale is then parked and the shift's cash count is understated. | Attach the sale to the shift that was open on that register at `sold_at` (closed or not). Flag it `late` so the shift and settlement reports show it as a late offline sale (US-507 already has that category). Park only when no shift covered `sold_at`. |
| **F9** | Medium | Stock rows are locked in basket order, and deadlocks become 500s | `sales.js` stock loop, `inventory.js` `moveStock` and other callers | A sale and a stock count, transfer, PO receipt or online order touching the same products in a different order can deadlock (`40P01`). The loser returns a 500. Concurrent replays of the same sale key hit the unique index (`23505`) and also return a 500. | Sort products by id before calling `moveStock` in every caller. In `withTenant`, retry the whole transaction up to 2 times on `40P01` and `40001`. In the sale handler, map `23505` on `(tenant_id, idempotency_key)` to a replay of the existing sale. |
| **F10** | Medium | Orphan-card refunds race with a sale that uses the same intent | `cardGateway.js` `refundOrphans` | The job reads `succeeded AND sale_id IS NULL` without a lock, calls `gateway.refund`, then updates. A sale that claims the intent in between is recorded as paid by card while the customer's money is refunded. Two instances can also refund twice. | Claim first with `UPDATE card_payment_intents SET status='refunding' WHERE id=$1 AND status='succeeded' AND sale_id IS NULL RETURNING`, commit, then refund with the intent id as the idempotency key. The checkout's `FOR UPDATE` then sees `refunding` and refuses. |
| **F11** | Low | The till's clock sets `sold_at` | `sales.js` L57-61 | A time more than 5 minutes ahead or more than 7 days old is silently replaced with the server's time. A sale lands on the wrong business day, after its accounting journal was posted. | Keep the till's time in a separate column. When it is overridden, audit it (`sale.sold_at_adjusted`). Send the device's clock offset (measured against the server's `Date` header) with the heartbeat, and warn on the Registers page when it drifts more than 2 minutes. |
| **F12** | Low | Infrastructure single points | `docker-compose.yml` | There is one PostgreSQL instance (PITR covers data loss, not downtime). Rate limits and the catalogue cache are per instance. The outbox exists only on the device until it syncs. | A streaming replica with automatic failover (Patroni or a managed Postgres) when there is more than one region. Move token buckets to Postgres or Redis if the instance count grows past 2. The heartbeat already reports `queued_sales`: alert when it stays above 0 for more than an hour. |

## Suggested order of work

1. **F2 and F1 together**: pool split, timeouts and the webhook claim-then-send. This removes the platform-wide outage.
2. **F3**: the till queues instead of failing, so any remaining server trouble stops costing sales.
3. **F4, F5, F10**: the job runner and claim-then-call for every payment side effect. These close the double-charge and double-refund paths.
4. **F6**: the receipt counter table and billing outside row locks.
5. **F7, F8, F9**: offline conflict rules and deadlock handling. ADR 0002's rules 7 and 9 should be updated to match.
6. **F11, F12** as time allows.

## Tests to add with the fixes

- **F1/F2:** point a webhook endpoint at a server that never answers, queue 500 deliveries, and check that `/api/auth/me` for another business still answers in under 1 s.
- **F3:** make `/api/sales` return 503, then hang, and check that the sale is queued and syncs exactly once when the server recovers.
- **F5/F10:** make the commit fail after the acquirer or gateway succeeds (inject an error), and check there is a single capture or refund on retry.
- **F6:** hold a `FOR UPDATE` on the tenant row (simulating a slow plan change) and check that checkout still completes.
- **F9:** run two concurrent sales with products [A, B] and [B, A] while completing a stock count, with no 500s.
- Extend `./build.sh loadtest` with one business whose webhook endpoint times out. p95 for the others should stay under 800 ms.

## Implementation log

| Fix | Branch | What changed |
|---|---|---|
| F2 | `fix/db-pool-isolation` | Separate pools for requests (admin 15, app 20) and background jobs (admin 5, app 3); jobs reach theirs through `runAsJob` (`src/jobs.js`), so callers keep using `adminPool` and `withTenant`. Every pool has a connect timeout (5 s for requests), a statement timeout and an idle-in-transaction timeout, and an `error` listener. A busy database answers 503 with `Retry-After: 2`. Timers stop when the instance drains. |
| F1 | `fix/webhook-delivery` | Deliveries are claimed with a 2-minute lease in one statement (`047_webhook_leases.sql`), sent 10 at a time with no transaction open, and each result is recorded in its own statement. At most 5 per endpoint per run, so a dead receiver cannot crowd out other businesses. DNS lookups time out after 5 s. A lease left by a stopped instance is taken over when it runs out. |
| F3 | `fix/till-offline-fallback` | The till's checkout gives up after 8 s and keeps the sale on the device when there is no connection, no answer, or the server is busy or failing (5xx, 429, 408, 409 with Retry-After); not on 401 or a refusal. The rule is `queueAfterOnlineFailure` in `public/shared/outbox.js`, tested on the server. A card the terminal already approved keeps its `intent_id` in the queued sale, so the sync links that payment instead of capturing the card again. |
| F4 | `fix/job-runner` | `src/jobs.js` skips a tick while the previous run of the same job is still going, and singleton jobs (the default) run only where they hold the job's lease in `job_leases` (`048_job_leases.sql`). The lease is taken in one statement, renewed every 40 s while the job runs, released with the outcome and last error, and lapses within 2 minutes if the instance stops. Webhook delivery, card capture, campaign delivery and the metrics flush stay on every instance (`singleton: false`), because they split their work row by row. |
| F5 | `fix/card-capture` | Offline card capture claims payments with a 2-minute lease (`payments.capture_lease_until`, `049_capture_leases.sql`), calls the acquirer with no transaction open and with `tillcloud-payment-<id>` as the idempotency key, then records the result. A capture whose answer was lost is retried with the same key and returns the first result, so the card is charged once. Checkout waits at most 3 s for the capture before answering the till. Mobile money reconciliation asks the provider outside any transaction and applies each answer in its own; a failed lookup skips that request only. |
| F6 | `fix/receipt-counter` | Receipt numbers come from a `receipt_counters` row per business (`050_receipt_counters.sql`), so checkout no longer writes the `tenants` row. A trigger keeps `tenants.receipt_seq` increments from the previous release on the same counter during a blue/green switch. Plan changes and renewals lock the business `FOR NO KEY UPDATE`: `FOR UPDATE` also blocked every sale's foreign-key check (`KEY SHARE`), which the test for this fix uncovered. Renewals run one business per transaction, and every subscription charge carries an idempotency key (renewal by period, dunning by attempt, plan change and paying an invoice by the request's `Idempotency-Key`), so a charge whose transaction failed is not charged again. |
| F7 | `fix/offline-after-lapse` | When the trial or subscription has lapsed, an offline sale whose `sold_at` is before the lapse (`trial_ends_at`, or the earlier of `canceled_at` and `current_period_end`) is recorded and audited as `sale.offline_before_lapse`; online sales and later offline ones are still refused with 402. The check now runs after the replay check, so a sale already recorded is always answered. |
| F8 | `fix/offline-late-shift` | An offline sale joins the shift that was open on its register at `sold_at`, even if it has closed since, and is audited as `sale.late_offline`. The shift summary and screen show late offline sales, their cash, and the variance once that cash is counted. Only a sale from a time no shift covered (with none open now) is still refused. ADR 0002 rule 7 is updated. |
| F9 | `fix/stock-lock-order` | Every multi-product stock change (sales, refunds, stock counts, transfers, purchase-order receipts, online orders) works in product id order (`byProductId`, matching PostgreSQL's uuid order), so they can't deadlock on each other. `withTenant`/`tx` take an opt-in `retries` for deadlock and serialization failures, used by sales and refunds, which only touch the database. The same sale sent twice at once (unique key on its idempotency key) is retried into a replay instead of a 500. |
| F10 | `fix/orphan-refund-claim` | The orphan refund job claims each unused approved card payment (`status = 'refunding'`, migration `051`) in one statement with `SKIP LOCKED` before calling the gateway, with `tillcloud-orphan-refund-<id>` as the refund's idempotency key. A sale holding the payment is skipped; a sale that comes later is refused with a clear message. A claim whose answer was lost stays claimed (it is never handed back to a sale) and is retried with the same key after 2 minutes. |
| F11 | `fix/till-clock` | The till's own sale time is kept in `sales.till_sold_at` (`052_till_clock.sql`). When the server overrides it (more than 5 minutes ahead, or older than 7 days), the override is audited as `sale.sold_at_adjusted`. The heartbeat sends the till's clock; each register's offset is stored, and the Registers page flags a clock more than 2 minutes fast or slow. |
| F12 | `fix/stale-outbox-alert` | Application part only. Each register records since when sales have been waiting on it (`queued_since`, `053_stale_outbox.sql`). A till still reporting in with sales waiting for over an hour (a stuck sync, where the sales exist only on that device) emails managers once and is logged as `register.queue_stuck`; the Registers page shows "since … : not syncing". The alert resets when the queue empties. **Not done here:** a PostgreSQL replica with automatic failover, and moving per-instance rate limits and cache to shared storage. These are deployment decisions, and nothing needs them until there are more than two instances or a second region. |
