# TillCloud POS (MVP)

A multi-tenant cloud point of sale: many businesses share one platform, and each business's data is isolated from the others by PostgreSQL row-level security. The product plan is in [docs/product-backlog.md](docs/product-backlog.md).

## Quick start

Requirements: Docker with Compose v2, and about 1 GB of free disk space.

```bash
./build.sh          # build, start, load demo data
```

Then open http://localhost:8080. To use a different port, set `APP_PORT` in `.env`.

| Command | What it does |
|---|---|
| `./build.sh` | First run: creates `.env` with random secrets, builds the images, starts the stack, loads demo data |
| `./build.sh up` | Start or restart without seeding |
| `./build.sh seed` | Load demo data if it isn't there yet |
| `./build.sh reseed` | Wipe **all** data and load fresh demo data |
| `./build.sh test` | Run the automated tests inside the app container |
| `./build.sh logs` / `psql` / `status` | Follow app logs, open a database shell, show containers |
| `./build.sh down` | Stop (data is kept) |
| `./build.sh destroy` | Stop and delete the database volume (asks first) |

## Demo accounts

Every staff password is `password123`.

| Business | Type and currency | Logins |
|---|---|---|
| `kofis-corner`: Kofi's Corner Shop | Retail, GHS, 15% VAT added at the till, **trial with 6 days left** | `kofi@kofis-corner.test` owner, `abena@…` manager, `yaw@…` cashier |
| `ama-cafe`: Ama's Café | Café, GHS, VAT included in prices, 2 stores, 3 tills, size variants | `ama@ama-cafe.test` owner, `kwame@…` manager, `esi@…` and `nana@…` cashiers |
| `healthplus`: HealthPlus Pharmacy | Pharmacy, NGN, 7.5% VAT plus zero-rated medicines, 2 stores | `chidi@healthplus.test` owner, `ngozi@…` manager, `tunde@…` cashier, `aisha@…` read-only |
| `bella-salon`: Bella Hair Studio | Salon, USD, **suspended** for non-payment | `bella@bella-salon.test`: sign-in is refused |

- `efua@books-and-tax.test` is an accountant at both Kofi's and Ama's, so she is asked to choose a business when she signs in.
- Click your name in the top bar for **My account**: turn on two-factor sign-in (any authenticator app works) and see where you're signed in. Demo accounts start without it.
- `admin@tillcloud.test` / `admin12345` opens the platform console, where tenants can be suspended and reactivated.
- Till PINs (use **Switch user** and the manager-approval prompts): owner `1111`, manager `2222`, cashier `3333`.

Kofi's Corner Shop and HealthPlus track stock: levels come from a stock take yesterday, and a few items are deliberately low or out of stock so the alerts have something to show. Both also have two suppliers and three purchase orders: one received, one sent and due tomorrow, one still a draft. The café and salon don't track stock (drinks are made to order and services aren't stock). Each business has about 30 days of trading history: sales, split tenders, discounts, refunds, shifts with cash counts, paid-outs and audit entries. Today's shifts are left open so you can sell straight away. All demo data is fictional.

## What the MVP covers

| Area | Backlog stories |
|---|---|
| Self-serve sign-up wizard (resumable) with email confirmation before first login, business profile, 14-day trial, password reset by email | US-101, 102, 104, 1103 |
| Tenant isolation with PostgreSQL RLS, plus automated cross-tenant tests | US-103 |
| Roles (owner, manager, cashier, accountant, read-only), staff invites, till PIN with lockout, manager PIN approvals | US-201, 202, 204, 205 |
| Custom roles: owners build roles from the permission list with their own discount limit; changes apply immediately; managers cannot hand out permissions they lack; Kofi's and Ama's have an example "Supervisor" role | US-203 |
| Two-factor sign-in with an authenticator app and one-time recovery codes; owners can require it for owners and managers | US-206 |
| Server-side sessions: devices lock after the business's idle time (default 15 minutes) and unlock with a staff PIN; see and sign out your own devices; owners sign staff out of every device; a password reset signs out everywhere | US-207 |
| Stores, registers, products, variants, categories, tax rates (inclusive or exclusive), CSV import with dry run | US-301, 302, 303, 304, 307 |
| Modifiers for menus: option groups (e.g. milk, sugar, extras) that can be required or optional, single or multiple choice, with price changes, attached to any number of products; the till asks for them when the item is added and they print on the receipt. Ama's Café has Milk, Sugar and Extras | US-305 |
| Price lists: set different prices per store or for customer groups (e.g. trade buyers); the customer's list wins over the store's, and products missing from a list sell at the normal price. Kofi's has a Trade list for two regulars; Ama's Airport City store sells from an Airport list | US-306 |
| Till: scan, tap or search; quantities; line and basket discounts; hold and recall; void; refunds against the receipt; printable receipts | US-401 to 407 |
| Inventory: stock per store and variant, updated by every sale and refund; overselling refused unless the business allows it; adjustments with reasons and full history; reorder points with dashboard and email alerts; opening stock and CSV `stock` column | US-601, 602, 603 |
| Purchasing: suppliers; purchase orders from draft to sent (emailed to the supplier), partly received, received or closed; receiving adds stock and updates cost to the weighted average; "Order low stock" drafts an order from items at their reorder point | US-604 |
| Stock counts (Inventory → Stock counts): full counts of every stocked product or cycle counts of a category or chosen products; blind by default; entry on a tablet by scanning (+1 per scan) or typing, or from a printable PDF count sheet; the system quantity is taken when each item is counted so sales during the count are not variances; variance report with accuracy, shrinkage, overage and net value at cost (CSV too); completing corrects stock with 'count' movements, optionally zeroing what a full count never found; cancel leaves stock alone | US-605 |
| Stock transfers between stores (Inventory → Transfers): drafts with numbered transfers (TR-0001); dispatch takes the stock out of the sending store, refused if it does not have enough; while in transit it shows on the Inventory page (in and out per product) but cannot be sold anywhere; receiving adds what actually arrived, a shortfall needs a note; cancelling in transit returns the stock; every step is a stock movement linked to the transfer | US-606 |
| Customers: find or add a customer at the till by name, phone or email, with a duplicate warning; profile with visits, spend, average basket, favourite products and purchase history | US-701, 702 |
| Loyalty points: each business sets points earned per unit spent, point value, minimum to redeem and the largest share of a sale points can pay; points are taken off before tax and never count towards a cashier's discount limit; refunds reverse points in proportion; append-only points ledger with owner corrections. On at Kofi's (1 point per cedi) and Ama's (2 points per cedi) | US-703 |
| Marketing consent recorded at the till or in the back office, with a full history of who recorded each change and how; the marketing export only includes customers who currently agree | US-704 |
| Marketing campaigns (Customers → Campaigns): email or SMS to a segment built from last visit (visited within / not visited for N days), spend (optionally over a window), visit count and store; live preview of who it reaches and who is left out for lack of consent or contact details; personalised with {{first_name}}, {{points}} and {{business}}; send now or schedule; only consenting customers are messaged and consent is checked again as each message goes out; every message has an opt-out link that withdraws consent; delivery statistics per campaign (delivered, failed or bounced, skipped, unsubscribed) and customers who came back within 14 days with their spend. Email and SMS are simulated (server log) | US-705 |
| Table service: floor plan per store, one open order per table, items grouped into courses and held until sent, kitchen display with tickets (bump, recall, print, late tickets highlighted), voids with reasons, moving a party, and the bill handed to the till (closing the table when fully paid). Ama's Café has tables at both stores and a table mid-meal on the patio | US-409 |
| Split bills: by amount (any mix of tenders, with ÷2 to ÷5 even-split helpers) or by item, where each person pays for their own items, gets their own receipt, and the rest stays in the basket for the next person | US-408 |
| Mobile money: the till sends a payment request to the customer's phone, the provider confirms with a signed webhook, and the sale can only use a confirmed payment, once; lost webhooks and unanswered requests are reconciled automatically; a reconciliation report shows matched payments, customers charged without a sale, declines and typed-in references | US-503 |
| Daily settlements: a statement per gateway (card, mobile money) for each closed day with fees, net payout and payout reference, compared with what the tills recorded; differences are explained (typed-in references, customers charged without a sale, late offline sales); CSV export | US-507 |
| Cash, card and mobile money tenders, split payments, shifts, paid-outs and cash drops, drawer reconciliation | US-501, 504, 505, 506, 408 |
| Offline selling: catalog cached on the device, sales queued and synced with idempotency keys | US-901, 902 |
| Register status: every till reports in each minute (also while locked, without keeping the session awake) with its count of offline sales waiting; managers are emailed once when a register with an open shift is silent longer than the business allows (default 30 minutes), and its return is logged. Ama's Patio till is shown not reporting | US-904 |
| Offline cards: each business sets the largest card sale it accepts offline (0 = cards need a connection); offline card payments sync as pending, are charged when the card gateway answers (retried every 30 seconds), and any that fail appear under Sales → Payment issues for a manager to resolve. Kofi's and Ama's accept cards offline and have one declined offline card to follow up | US-903 |
| Dashboard, sales by product, category, cashier, store, day or payment method, tax report, CSV export | US-801, 802, 803 |
| Gross profit and margin % per product and category, using the cost recorded on each sale line, so cost changes never restate past periods | US-804 |
| Public REST API (`/api/v1`) with an OpenAPI 3.1 spec at `/api/v1/openapi.json` and docs at `/api-docs.html`; API keys made in Settings → API keys, limited to chosen permissions (never more than their creator's), rate limited per key with standard headers, shown once, stored hashed, revocable | US-1001 |
| Webhooks (Settings → Webhooks) for `sale.created`, `sale.refunded` and `stock.changed`: queued in the same transaction as the change, sent as HMAC-SHA256-signed HTTPS POSTs (`X-TillCloud-Signature: t=…,v1=…`), retried with back-off (1 min → 12 h) then marked failed, delivery log with resend, test event, signing secret shown once and stored encrypted, private-network URLs refused | US-1002 |
| Accounting export (Settings → Accounting): one balanced journal per store per business day: takings by tender, revenue after discounts and excluding tax (optionally per category), tax payable, cost of goods sold against inventory, and any difference to over and short; mapped to the business's own account codes; posted to Xero or QuickBooks (simulated) by hand or automatically after a chosen hour, or downloaded as CSV. Posting is idempotent: each journal has a stable reference recorded before sending and deduplicated by the ledger, failed postings are retried unchanged, and a day that changes after posting (a late offline sale) gets a correction with only the difference | US-1003 |
| Online store sync (Settings → Online store; Shopify, simulated in-app with a shop admin to try it): two-way product sync. A name or price changed on one side is copied to the other, products created online are imported and POS products are listed online, and if both sides changed the same product the POS wins and the conflict is logged. Stock always follows the POS: online orders arrive by signed webhook (HMAC), come off the chosen store's stock once per order, and the POS quantity is pushed back, overwriting any different online stock. Syncs every 5 minutes or on demand, with a sync log and order list. Online order revenue stays in the shop's own reports | US-1004 |
| Plans with enforced limits, subscription checkout, invoices | US-1101, 1102 |
| Plan upgrades and downgrades prorated by the days left in the period (upgrade charged now, downgrade left as account credit used by later invoices), preview before paying, downgrade blocked with a clear message when usage is over the new plan's limits, cancel at period end (and undo), hourly renewal job | US-1104 |
| Dunning: a declined renewal makes the subscription past due (tills keep selling), retries on a schedule the platform team sets (default days 1, 3, 7 after the first failure), emails the business after each failure with the date it will be suspended, lets the owner pay the unpaid invoice from Settings, and suspends the business after the last failed retry; platform console lists failed payments with retry-now and recovered revenue | US-1105 |
| SaaS metrics for the platform team (Metrics page): MRR and its trend, ARR, paying businesses and average revenue each, new and churned businesses, logo and revenue churn, trial conversion, cash collected; computed from subscription invoices into a daily table by the hourly job (recompute on demand), with a table view of the chart; reconciliation of paid invoices against the payment provider's own charge records, flagging anything on one side only | US-1106 |
| Personal data requests (Customers → Privacy requests): log a customer's request for a copy of their data or its deletion, with a 30-day deadline, identity check, reminder a week before it is due, and rejection with a reason; a copy is a downloadable JSON file (deleted 30 days later); erasure anonymises the customer and removes or masks their details from receipts, mobile money records, the activity log, webhook messages and parked baskets in one transaction, while their sales stay in the books | US-1205 |
| Audited support impersonation: from the platform console a support agent signs in as a business's user with a required reason, for 5–60 minutes; the business's owners are emailed at once; changes are attributed to "agent (support) as user" in the business's audit log, and every request (including refused ones) is recorded and viewable; sign-in, staff, billing, API key and webhook changes and customer-data exports are refused; the session ends by itself, from the banner, or by the platform team | US-1302 |
| Feature flags (platform console → Flags): each flag is on for a business by its own override, else its plan, else the default; read per request with a 5-second cache so changes apply without a redeploy; enforced on the server (table service, mobile money requests, public API and API keys, webhooks, scheduled reports) and hidden in the app when off; overrides appear in the business's audit log | US-1304 |
| In-app help centre: a Help button on every screen opens the articles for that screen, with full-text search across the help centre (word starts match, the current screen's articles first, highlighted snippets); context links on key screens (inventory, stock counts, transfers, campaigns, reports, forecast); related articles and "was this helpful?" feedback. Platform admins write, preview, publish and assign articles to screens in the platform console, and see views and helpfulness; 16 starter articles ship with the app | US-1305 |
| Take your data and leave (Settings → Your data & account, owners only): download every record as one JSON file or a zip of CSV files (secrets left out, spreadsheet formulas defused); close the business with password and business-ID confirmation, which signs staff out and cancels the subscription; owners can still export or reopen for 30 days (emailed at closure and a week before), after which the business and logins used by no other business are permanently deleted | US-106 |
| Custom domains (Settings → Custom domain, Growth and Enterprise via the `custom_domains` flag): up to three domains per business; ownership proved by a DNS TXT record (`_tillcloud-challenge.<domain>`) and routing by a CNAME to `custom.tillcloud.app`; checked on demand and every 10 minutes, giving up after 7 days; a TLS certificate is issued automatically once verified (ACME, simulated) and renewed 30 days before expiry, keeping the current one if a renewal fails; the sign-in page on a custom domain shows the business's name and signs in to it | US-107 |
| Scheduled report emails (Reports → Scheduled emails, behind the `scheduled_reports` flag): any report sent daily, weekly or monthly at a local hour in the business's time zone, covering the period just ended, as a PDF (generated in-house) or CSV attachment; send-now; one-click unsubscribe link and List-Unsubscribe header; skipped with a reason if the recipient leaves, loses report access or the feature is withdrawn | US-805 |
| Stores & forecast (Reports → Stores & forecast): every store on the same metrics (net sales, sales, average basket, items per sale, gross profit and margin, refund rate, share of sales with a customer, sales per shift hour), ranked with share of total and change against the previous period of the same length, CSV export; forecast for 7–28 days from the same weekday over the last 8 weeks (recent weeks weigh more) adjusted by the 4-week trend, with a likely range and last week's accuracy measured by forecasting it blind; hourly staffing guide per weekday at a chosen number of sales per person per hour; stock cover per product with days left and a suggested order | US-806 |
| Head office (Head office, for anyone with report access in a business with several stores): every store today side by side and added up, against the same weekday last week up to the same time; average basket, last sale, registers online, open shifts, queued offline sales and low stock per store; hourly chart and top sellers for all stores or one store (switcher remembered for the session); refreshes every 30 seconds. Staff can be limited to some stores (Staff → edit → Stores they can see): the database itself hides other stores' sales, registers, shifts, stock, counts, transfers, purchase orders, tables and journal postings from them, so every list, report and export follows; a limited manager can only give access within their own stores | US-1401 |
| Franchise catalog (Store catalog): head office keeps one central catalog and sets the rules (stores may change nothing, prices, or prices and the menu; optional largest difference from the central price); each store's own prices and items taken off its menu apply on its tills, its table orders and the server-priced sale (customer price list, then store price, then store price list, then central); a reason is required, every change is kept in an append-only history with who, when and the central price at the time, and in the audit log; head office sees all overrides, store prices pushed outside the limit by a later central price change are flagged; staff limited to some stores cannot edit the central catalog and only change their stores; reset a store to central in one step | US-1402 |
| Single sign-on (Settings → Single sign-on, Enterprise via the `sso` flag): OpenID Connect with any identity provider (Entra ID, Okta, Google Workspace, Auth0…): discovery from the issuer, authorization code flow with PKCE, state and nonce, ID tokens checked against the provider's published keys, issuer, audience and expiry; email domains claimed by one business; "Sign in with SSO" on the sign-in page; staff created on first sign-in (just-in-time) with the role mapped from their IdP groups (built-in or custom roles, first match wins, optional default role), roles re-synced at each sign-in (a changed role ends old sessions), owners never changed; optional requirement that staff on the domains use SSO (owners keep their password); every connection change, provisioning, role change and SSO sign-in in the audit log. SAML is not supported | US-1403 |
| Data residency: a business chooses its data region at sign-up (Africa, EU or US) and is pinned to it — a database trigger refuses any change; a deployment serves the regions in `SERVED_REGIONS` (one deployment per region in production) and sends sign-ups for other regions to that region's address without storing anything; daily backups (and Back up now in Settings → Data region) are written only to the region's own backup storage (simulated object storage that refuses other regions' buckets), checksummed, kept 30 days and listed for owners; the platform console shows each business's region and last backup | US-1404 |
| Card payments through a gateway (Settings → Card terminals): pair a Stripe Terminal reader with a register using its pairing code; that register sends each card payment to the reader as a payment intent and the sale is only made once the gateway approves it (signed, timestamped webhooks, with a direct status check if a webhook is missed); declined, cancelled or unapproved cards never create a sale, an intent pays for one sale only and must match the amount; cards charged but never used for a sale are refunded automatically after 30 minutes; receipts show the card brand and last four digits; registers without a reader keep recording standalone card machines; the gateway is simulated in this build (demo buttons to tap or decline a card) | US-502 |
| PCI DSS scope kept to SAQ A: cards are read only by the gateway's terminal; TillCloud keeps gateway tokens, card brand and last four digits; every API request is checked and anything that looks like a card number (13–19 digits, scheme prefix, valid Luhn digit) is refused with 400 before it reaches a handler or the database (phone and barcode fields excepted; product imports checked column by column); logs mask card numbers to the first six and last four digits; the platform console's Compliance page records the annual SAQ A (and restore and penetration tests) and shows what is overdue; scope and procedure in `docs/compliance/pci-saq-a.md` | US-1204 |
| Append-only audit log | US-1201 |
| Platform console: tenants, MRR, suspend and reactivate | US-105, 1301 |

**Simulated in this MVP:**
- **Card and mobile-money payments** don't call a real provider. Entering the reference `DECLINE` simulates a declined payment.
- **Subscription payments** are simulated too.
- **Mobile money** uses a simulated provider that works like the real collection APIs (request to the phone, approval, signed webhook). Numbers ending `0000` are declined, numbers ending `9999` never answer (the request expires after 5 minutes), and anything else is approved after a few seconds. `src/momo.js` is where a real provider plugs in.
- **Emailed receipts and staff invitations** are written to the audit log, and new staff get a one-time temporary password shown on screen.
- **Sign-up confirmation emails** are printed in the app log too (look for `#/verify/...`). Demo accounts and staff added by an owner count as already confirmed.
- **Low-stock alert emails** to owners and managers, and **purchase orders emailed to suppliers**, are printed in the app log as well.
- **Password reset emails** ("Forgot password?" on the sign-in and sign-up pages) are printed in the app log instead of being sent. Run `./build.sh logs` and open the `#/reset/...` link shown there. Links work once, expire after 30 minutes, and resetting signs out every existing session.

## Architecture

```
app/
  db/migrations/   SQL schema, RLS policies, append-only audit trigger
  src/
    server.js      Express app, security headers, error handling
    db.js          two pools: pos_app (RLS enforced) and the owner pool (sign-up, platform console, seeding)
    auth.js        JWT sessions, role checks, manager PIN approvals, PIN lockout
    routes/        auth, settings/staff/billing, products, sales, shifts, reports, platform
    seed.js        demo data
  public/          browser app (plain ES modules, no build step)
    shared/calc.js basket and tax maths shared by the browser and the server
  test/            node:test suites (isolation, checkout, approvals, refunds, shifts, maths)
```

Every tenant request runs in a transaction that sets `app.tenant_id`. The application connects as `pos_app`, a role that is neither a superuser nor a table owner, so PostgreSQL applies the RLS policies to every query it makes, even if the application code has a bug.
