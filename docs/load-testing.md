# Checkout load test (TE-05)

The load test sends real sales to a running server and checks that checkout holds
up at 10 times the expected peak. That is the server's share of the 20-second
checkout target.

```sh
./build.sh loadtest          # full run: 50 businesses, 60 s
./build.sh loadtest --quick  # CI run: 10 businesses, 20 s
```

The script is `app/load/checkout.mjs`. It runs inside the app container and calls
the live server over HTTP at `BASE_URL`, which defaults to `http://127.0.0.1:8080`.
It then removes the businesses it created.

## Expected peak

| Assumption | Value | Setting |
|---|---|---|
| Businesses trading at the same time (pilot) | 50 | `LOAD_TENANTS` |
| Registers per business | 2 | `LOAD_REGISTERS` |
| Sales per register per minute in the busiest hour | 1 | `LOAD_PEAK_SALES_PER_REGISTER_MIN` |
| Load multiplier | 10× | `LOAD_MULTIPLIER` |
| Duration | 60 s | `LOAD_SECONDS` |

This works out to an expected peak of 1.7 sales a second, so the test runs
16.7 sales a second, 1,000 sales in a minute.

- Every till's catalogue (`GET /api/products`) is reloaded on every 10th sale.
- Baskets hold 1 to 4 lines.
- Each sale is paid in cash.
- Each business stays within its plan's rate limit (TE-04): at 20 sales a
  minute, each business is well under the Starter plan's 600 requests a minute.
- The run is open-loop: sales start on a fixed schedule whether or not earlier
  ones have finished. A slow server therefore shows up as higher latency rather
  than as a lower request rate.

## Pass criteria

| Measure | Threshold | Setting |
|---|---|---|
| Failed checkouts | ≤ 1% | `LOAD_MAX_ERROR_RATE` |
| p95 latency (catalogue plus sale) | ≤ 800 ms | `LOAD_MAX_P95_MS` |
| p99 latency | ≤ 2,000 ms | `LOAD_MAX_P99_MS` |
| Slowest checkout | ≤ 5,000 ms | `LOAD_MAX_MS` |
| Throughput achieved | ≥ 95% of target | |

If any threshold is broken, the command exits with status 1. CI runs the quick
version after the test suite.

## Baseline

The full run on the single-container development stack (one app process,
PostgreSQL 16 with TLS and WAL archiving), December 2026:

| Sales | Errors | p50 | p95 | p99 | Max |
|---|---|---|---|---|---|
| 1,000 at 16.7/s | 0 | 108 ms | 138 ms | 201 ms | 360 ms |
