# ADR 0002: Local-first data model for the till (TE-06)

- **Status:** Accepted
- **Date:** 2026-12-05
- **Enables:** US-901 Offline selling, US-902 Offline sync with idempotency, US-903 Offline card payments
- **Builds on:** TE-02 (sales ledger), TE-03 (idempotency keys)

## Context

A till has to keep trading when the shop's internet drops. That includes a
browser reload, a crash, or a restarted device while offline. A sale rung up
offline must reach the back office exactly once.

The first version (US-901/902) kept the offline queue and the catalogue in
`localStorage`. That had five problems:

- **Small and fragile.** `localStorage` holds about 5 MB and is written all at
  once, with no transactions. A full catalogue plus a long queue could fail to
  save without any error.
- **Unsafe across tabs.** Two tabs read and rewrote the whole queue. One tab
  could drop a sale another had just added, or both could send the same sale.
- **Fixed retry interval.** The queue retried every 20 seconds, with no
  backoff. A failing sale blocked the rest of the queue until a server error
  moved it aside.
- **Offline reload failed.** A reload or restart without a connection showed
  "Cannot reach the server". The app's code and the signed-in session needed
  the network.
- **Stale prices on sync.** The server priced a synced sale at the time it
  arrived. If a price changed while the till was offline, the record differed
  from what the customer paid. A cash sale could even be refused as underpaid.

## Decision

The till is **local-first for selling**. Everything a cashier needs to ring up
a sale is on the device. The server remains the authority for everything else.

### What lives on the device

| Data | Where | Kept until |
|---|---|---|
| App shell (HTML, JS, CSS) | Cache Storage, through a service worker (`public/sw.js`, served by `src/offlineShell.js`) | The next release replaces it |
| Outbox: sales rung up offline | IndexedDB `tillcloud` → `outbox` (key: the sale's idempotency key) | The server confirms it (200/201) |
| Sales the server refused | IndexedDB `failed` | A manager discards them (Settings → This device) |
| Catalogue per store (prices, tax, modifiers, stock as last seen) | IndexedDB `kv` → `catalog:<tenant>:<store>` | Replaced on every successful load |
| Signed-in session (`/auth/me`) | IndexedDB `kv` → `me`, tied to the session token | Sign-out, or a new sign-in |
| Small UI state: token, chosen register, basket draft | `localStorage` | As before |

`public/js/localStore.js` wraps this. Reads come synchronously from an
in-memory copy loaded at start-up. Every write goes to memory and to IndexedDB,
and the caller can await the IndexedDB commit.

A sale's receipt is shown **only after its outbox record has been committed**.
If the write fails, the cashier sees an error, not a receipt. Other tabs hear
about changes through a `BroadcastChannel` and reload what changed. Where
IndexedDB is unavailable (some private windows), the same data goes to
`localStorage`. Settings → This device says which store is in use.

The store asks the browser for persistent storage, so it is not evicted under
storage pressure. Data left over from the earlier `localStorage` version is
moved into IndexedDB once, keeping each sale's idempotency key.

### The app shell

The service worker uses a **network-first** strategy:

- When online, every file comes from the server, so a release is picked up at
  once.
- The cached copy is used only when the server cannot be reached, or takes
  more than 4 seconds.
- The worker's file list and cache version are generated from `public/` when
  it is served. The version is a hash of the files' content, so each release
  gets a new cache and the old one is deleted.
- API calls are never cached by the worker.

### Sync

The sync rules (`public/shared/outbox.js`) are pure functions, tested on the
server.

- **Order:** sales are sent oldest first. A sale waiting to be retried is never
  overtaken by a later one, so the back office sees sales in the order they
  happened. The sale's own `sold_at` time is kept (within the last 7 days).
- **Exactly once:** each sale carries its idempotency key (TE-03, and
  `sales.idempotency_key`). A retry after a lost response returns the original
  sale; it never makes a second one.
- **Backoff:** after a failure, the wait doubles from 2 seconds up to 5
  minutes. It uses full jitter, so a shop's tills that reconnect together do
  not all retry in the same instant.
- **Reconnect:** when connectivity returns (the browser's `online` event, a
  successful health check, an unlock or a user switch), everything queued is
  sent at once, ignoring the backoff.
- **One sender:** only one tab per device sends, using the Web Locks API
  (`tillcloud-sync`).
- **Response handling:**

  | Server response | Meaning | What happens |
  |---|---|---|
  | 200, 201 | Synced | Removed from the outbox |
  | No connection, 401 (signed out or locked), 408, 429, 5xx, 409 with `Retry-After` | Not a verdict on the sale | Kept in order, backed off |
  | Any other 4xx, e.g. no open shift, product deleted, invalid data | Refused | Moved to `failed` for a manager; the rest of the queue carries on |

### Conflict rules

The server is the authority. These rules decide what happens when an offline
sale meets newer server state.

1. **Price changed while offline.** The price the till charged stands. The
   offline sale sends each line's `unit_price_cents`. If it differs from the
   current price, the server records the till's price and writes a
   `sale.offline_price_kept` audit entry with both prices. Online sales always
   use the server's price; anything the client sends is ignored.
2. **Stock ran out.** The sale is recorded and stock may go below zero (US-601).
   The goods have already left the shop.
3. **Product taken off the menu or made unavailable in the store.** The sale
   still counts.
4. **Product deleted.** The sale is refused and moved to `failed`. There is
   nothing left to record it against.
5. **Customer erased (GDPR, US-1205).** The sale is recorded without the
   customer.
6. **Table already closed by another till.** An offline bill is still recorded.
7. **Shift closed before the sale synced.** The sale joins the shift that was
   open on that register at `sold_at`, closed or not, and is audited as
   `sale.late_offline`. The shift's summary shows these late sales and the
   drawer variance once their cash is counted, since that cash was in the
   drawer when it was counted. Only a sale from a time no shift covered (and
   with no shift open now) is refused and moved to `failed` for a manager.
   (Changed by F8, `docs/failure-analysis.md`.)
8. **Card taken offline.** It is captured on sync. Above the business's offline
   card limit, it is flagged instead (US-903).
9. **Loyalty points.** Spending points needs a connection, because the balance
   is live. Points earned are added on sync.
10. **Same sale sent twice**, from two tabs or after a lost response. The
    idempotency key returns the first result.

## Consequences

- A till that has been online once keeps selling through a disconnect, a
  reload or a restart. It shows "Offline · N queued" until it syncs.
- A sale is never lost once its receipt has shown, short of the device's
  storage being wiped. Settings → This device shows how many sales are waiting.
- **Risk, accepted:** an offline-flagged sale can carry a price other than the
  current one. Each such sale is marked `offline`, every price difference is in
  the audit log with the cashier's name, and offline sales are only accepted
  from a signed-in staff member with `pos.sell`.
- What the till shows offline (stock counts, prices) is as of the last load.
  This is acceptable for selling. Back-office screens stay online-only.
- Web Locks, `BroadcastChannel` and service workers need a modern browser and a
  secure context (HTTPS, or `localhost` in development). Without them the till
  still works online, and offline until a reload.
