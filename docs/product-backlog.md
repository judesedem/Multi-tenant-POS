# Multi-Tenant POS Platform: Epics, User Stories & Product Backlog

**Written for:** the founding product and engineering team, to decide what gets built, in what order, and how success is measured.

---

## Status and next steps (8 December 2026)

**All 85 stories and 6 enablers have been built to some degree, but the MVP is not finished: 9 P0 stories (53 points) miss part of their acceptance criteria, and external services are still simulated.** CI passes on `dev`. `main` has not received this work.

"Built" for the other 76 stories rests on the README and the automated tests. They have not been re-audited criterion by criterion.

### Partly done (P0)

| ID | Story | Done | Missing | Points |
|---|---|---|---|---|
| US-201 | Staff invitations | Owner adds staff with a role; one-time temporary password shown on screen | Emailed invite, 7-day expiry, invitee sets their own password | 5 |
| US-407 | Receipts | Thermal (ESC/POS) and browser print | Emailed receipt (only an audit entry is written), SMS receipt, A4 PDF file | 8 |
| US-1103 | Free trial | 14-day trial, selling stops when it ends | Reminder emails at day 7, 12 and 14 | 5 |
| US-1301 | Tenant console | Tenant list with plan, status, last sale and owner email | Search by name, domain or email; last login; last sync in the list | 8 |
| US-802 | Sales reports | Date and store filters, CSV export | Register filter, PDF export on demand | 8 |
| US-1201 | Audit log | Append-only log, filter by action | Search by person, date or record | 8 |
| US-301 | Stores and registers | Store name and address; registers belong to one store | Timezone and tax rule set per store, device ID per register | 5 |
| US-104 | Business profile | Address, receipt header and footer, currency lock | Logo, locale, admin override for the currency lock | 3 |
| US-402 | Live basket totals | Totals update live | Logging of removed lines | 3 |

### Built, but simulated

These work end to end against stand-ins. No real business can rely on them yet.

| Area | Stories affected |
|---|---|
| Email and SMS delivery (written to the server log) | US-101, 407, 603, 604, 705, 805, 1103, 1105 |
| Card gateway and offline card capture | US-502, 903 |
| Mobile money | US-503 |
| Subscription payments | US-1102, 1104, 1105 |
| Accounting and online store connections | US-1003, 1004 |
| TLS certificates for custom domains, regional backup storage | US-107, 1404 |

### Not yet measured

- US-304: 10,000-row import in under 2 minutes.
- US-401: barcode scan adds an item in under 300 ms.
- Success metric: a 5-item checkout in under 20 seconds for a cashier. The load test (TE-05) measures the server only.

### What to do next, in order

1. **Send real email.** Choose a provider and replace the stand-in in `app/src/mailer.js`. Sign-up confirmation and password reset depend on it.
2. **Finish what email unblocks:** US-201 invitations, US-407 emailed receipts, US-1103 trial reminders.
3. **Close the other P0 gaps:** US-1301, US-802, US-1201, US-301, US-104, US-402.
4. **Choose and connect real providers** (open questions 3 and 5): card gateway, mobile money, subscription billing, SMS.
5. **Deploy to production:** managed secrets, real TLS, off-site backups, and a decision on database failover (F12 in `docs/failure-analysis.md`).
6. **Take the measurements above**, then release `dev` to `main`.
7. **Start the pilot:** 3 businesses for 30 days with no data loss and no tenant isolation incidents (MVP exit criteria, section 7).

Steps 1 to 3 need only code and an email provider account. Steps 4, 5 and 7 need business decisions and accounts.

---

## 1. Product Vision

A cloud point-of-sale platform that any type of small or mid-size business (retail shops, restaurants, pharmacies, salons, wholesalers) can sign up for, configure to its own needs, and run from any browser, tablet or till. One codebase serves many businesses (tenants). Each tenant's data, staff, branding, tax rules and billing are fully isolated from every other tenant.

**Business goal:** recurring subscription revenue from many tenants, with low onboarding cost and high retention.

---

## 2. Users and Personas

| Persona | Who they are | What they need most |
|---|---|---|
| **Platform Admin** (internal) | Our team running the SaaS | Onboard tenants, see health, handle support, manage plans |
| **Tenant Owner** | Business owner | Dashboards, multi-store view, billing, staff control, profit visibility |
| **Store Manager** | Runs one location | Inventory, refunds approval, shift reports, staff schedules |
| **Cashier** | Front-of-house sales staff | Fast checkout, works on a slow connection, simple screens |
| **Accountant** (external) | Works for many tenants | Exports, tax reports, read-only access |
| **Customer** | Buys from the tenant | Receipts by SMS/email, loyalty points |

---

## 3. Success Metrics

| Metric | Target (first 12 months) |
|---|---|
| Time to first sale after sign-up | under 30 minutes |
| Checkout time per transaction (cashier) | under 20 seconds for a 5-item basket |
| Monthly active tenants retained after 90 days | 80% or more |
| Transactions processed without data loss during outages | 100% (offline queue) |
| Uptime of checkout service | 99.9% or more |
| Tenant data leakage incidents | zero (any incident is a P0) |
| Net revenue retention | 110% or more |

---

## 4. Epic Overview

| ID | Epic | Purpose | Release |
|---|---|---|---|
| EP-01 | Tenant Onboarding & Lifecycle | Create, configure, suspend and delete tenants | MVP |
| EP-02 | Identity, Access & Roles | Secure login and per-tenant role-based access | MVP |
| EP-03 | Store & Catalog Management | Stores, registers, products, prices, taxes | MVP |
| EP-04 | Point of Sale Checkout | The fast cashier experience | MVP |
| EP-05 | Payments & Cash Management | Tender types, shifts, cash drawer reconciliation | MVP |
| EP-06 | Inventory Management | Stock levels, movements, purchase orders | R2 |
| EP-07 | Customers & Loyalty | Customer profiles, receipts, points | R2 |
| EP-08 | Reporting & Analytics | Sales, tax, staff and profit reports | MVP (basic), R2 (advanced) |
| EP-09 | Offline & Reliability | Keep selling when the network fails | MVP |
| EP-10 | Integrations | Payment gateways, mobile money, accounting, e-commerce, hardware | R2 / R3 |
| EP-11 | Subscription & Billing (SaaS) | Charge tenants, plans, usage limits | MVP |
| EP-12 | Security, Compliance & Audit | Tenant isolation, audit trail, data protection | MVP |
| EP-13 | Platform Operations & Support | Internal admin console, monitoring, support tooling | MVP (basic), R3 |
| EP-14 | Multi-Store & Enterprise | Head-office view, transfers between stores, franchise controls | R3 |

---

## 5. Epics and User Stories

Story points use a Fibonacci scale (1, 2, 3, 5, 8, 13). Priority: **P0** = must have for launch, **P1** = should have soon after, **P2** = nice to have.

### EP-01: Tenant Onboarding & Lifecycle

**Epic goal:** a new business can sign up and be selling within 30 minutes, without help from us, and the platform keeps every tenant's data in its own boundary.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-101 | As a business owner, I want to sign up with my email and create a tenant so that I can start using the POS. | Sign-up creates one tenant and one owner account. Email is verified before first login. Tenant gets a unique slug (e.g. `acme.pos.app`). | P0 | 5 |
| US-102 | As a business owner, I want a guided setup wizard (business name, currency, timezone, tax, first store, first register) so that I can start selling quickly. | Wizard can be skipped and resumed. Each step saves progress. Finishing the wizard lands the user on a working POS screen. | P0 | 8 |
| US-103 | As a platform admin, I want every tenant's data stored with a tenant key and isolated at the database level so that no business can see another's data. | Every tenant-owned table has `tenant_id` and row-level security. Automated test proves a user of tenant A cannot read or write tenant B rows. | P0 | 13 |
| US-104 | As a business owner, I want to set my business profile (logo, address, receipt header, currency, locale) so that receipts look like my business. | Settings apply to all new receipts. Currency cannot change after the first transaction without an admin override. | P0 | 3 |
| US-105 | As a platform admin, I want to suspend or reactivate a tenant so that I can enforce non-payment or policy breaches. | Suspended tenants cannot log in or take sales. Data is retained. Reactivation restores full access within 1 minute. | P0 | 5 |
| US-106 | As a business owner, I want to export all my data or close my account so that I am never locked in. | Export produces CSV/JSON for all tenant entities. Account closure starts a 30-day recovery window before permanent deletion. | P1 | 8 |
| US-107 | As a business owner, I want to use my own custom domain (e.g. `pos.mybusiness.com`) so that the system looks like my brand. | Custom domain with automatic TLS. Domain ownership is verified via DNS record. | P2 | 5 |

### EP-02: Identity, Access & Roles

**Epic goal:** the right people can do the right things in each tenant, and staff can switch quickly at a shared till.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-201 | As a business owner, I want to invite staff by email with a role so that they can join my tenant. | Invite expires in 7 days. Invitee sets their password on acceptance. A user can belong to several tenants with separate roles. | P0 | 5 |
| US-202 | As a business owner, I want predefined roles (Owner, Manager, Cashier, Accountant, Read-only) so that access is easy to assign. | Each role maps to a permission set. Permissions are checked on the server, not only hidden in the UI. | P0 | 5 |
| US-203 | As a business owner, I want to create custom roles from a permission list so that I can fit my own structure. | Custom role CRUD. Changing a role updates effective permissions immediately for its users. | P1 | 5 |
| US-204 | As a cashier, I want to log in to a shared till with a short PIN so that I can start selling in seconds. | PIN is 4 to 6 digits, locked after 5 failed attempts for 5 minutes. PIN is tenant-scoped and hashed. | P0 | 5 |
| US-205 | As a manager, I want to approve sensitive actions (refunds, voids, discounts above a limit) with my PIN so that cashiers cannot abuse them. | Approval prompt appears at the point of action. Approval is logged with the approver's identity. | P0 | 5 |
| US-206 | As a business owner, I want multi-factor authentication for owner and manager accounts so that accounts are hard to take over. | TOTP support. Can be enforced per tenant. | P1 | 5 |
| US-207 | As a security officer, I want sessions to expire after inactivity and to be revocable so that lost devices are safe. | Idle timeout is configurable per tenant (default 15 min for till terminals). Owner can revoke all sessions for a user. | P1 | 3 |

### EP-03: Store & Catalog Management

**Epic goal:** a business can model its locations, tills and products in a way that fits its industry.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-301 | As an owner, I want to create stores and registers (tills) so that sales are tied to the right location. | A store has address, timezone and tax rule set. A register belongs to exactly one store. Each register has a device ID. | P0 | 5 |
| US-302 | As a manager, I want to create products with name, SKU, barcode, price, cost and tax category so that I can sell them. | Product saved with all fields. SKU and barcode are unique within the tenant. Validation errors are shown inline. | P0 | 5 |
| US-303 | As a manager, I want product variants (size, colour) so that one product can have many sellable options. | Variants share a parent product. Each variant has its own SKU, barcode and price. | P0 | 8 |
| US-304 | As a manager, I want to import products from a CSV file so that I can move from my old system quickly. | Import previews rows, reports errors per row, and supports update-by-SKU. Import of 10,000 rows completes in under 2 minutes. | P0 | 8 |
| US-305 | As a manager, I want categories and modifiers (e.g. extra cheese, no sugar) so that restaurant and café menus work. | Modifiers can have price adjustments and be required or optional. Modifiers can be attached to multiple products. | P1 | 8 |
| US-306 | As a manager, I want different prices per store or price list (e.g. wholesale vs retail) so that one catalog serves many locations. | Price lists assigned to stores or customer groups. Missing price falls back to the default list. | P1 | 5 |
| US-307 | As an owner, I want configurable tax rules (rates, inclusive or exclusive, exemptions) so that I comply with local tax law. | Multiple tax rates per tenant. Receipts show tax breakdown. Tax-inclusive and exclusive prices both supported. | P0 | 8 |

### EP-04: Point of Sale Checkout

**Epic goal:** a cashier can complete a sale quickly and correctly with minimal training.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-401 | As a cashier, I want to add items by scanning a barcode, tapping a tile or searching so that I can build a basket quickly. | All three methods work. Barcode scan adds the item in under 300 ms on the till. Search matches name, SKU and barcode. | P0 | 8 |
| US-402 | As a cashier, I want to change quantities, remove lines and see totals update live so that I can correct mistakes. | Totals (subtotal, tax, discount, total) recalculate on every change. Removing a line is logged. | P0 | 3 |
| US-403 | As a cashier, I want to apply line and basket discounts (percent or amount) within my limit so that I can handle promotions. | Discount above the role's limit requires manager approval (US-205). Discount is shown on the receipt. | P0 | 5 |
| US-404 | As a cashier, I want to hold and recall a basket so that I can serve the next customer and come back. | Held baskets are tied to the register and cashier. Held baskets are listed and can be resumed. | P0 | 3 |
| US-405 | As a cashier, I want to process a return or refund against the original receipt so that stock and money are corrected correctly. | Refund links to original sale. Cannot refund more than sold. Refund needs approval if configured. Stock is returned to inventory when applicable. | P0 | 8 |
| US-406 | As a cashier, I want to void a sale before it is paid so that I can cancel a mistaken basket. | Void is logged with reason and user. Voided sales are never deleted, only marked. | P0 | 3 |
| US-407 | As a customer, I want a printed or emailed receipt so that I have proof of purchase. | Supports thermal printers (ESC/POS), A4 PDF, email and SMS. Receipt content matches tenant template. | P0 | 8 |
| US-408 | As a cashier, I want to split a bill between payment methods or between people so that customers can pay their way. | Split by amount or by item. Total of tenders must equal the sale total. | P1 | 5 |
| US-409 | As a restaurant owner, I want to manage table orders and send them to the kitchen so that service runs smoothly. | Tables with open orders, kitchen ticket printing or display, course firing. | P1 | 13 |

### EP-05: Payments & Cash Management

**Epic goal:** every tender is recorded, every drawer is reconciled, and cash cannot disappear unnoticed.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-501 | As a cashier, I want to take cash, card and manual tenders so that I can accept what customers have. | Each tender is recorded with type, amount and reference. Change due is calculated for cash. | P0 | 5 |
| US-502 | As an owner, I want card payments through a supported payment gateway so that card sales are settled to my bank. | Integration with at least one gateway (e.g. Stripe or Adyen). Card-present terminal support via gateway SDK. Failed payments do not create sales. | P0 | 13 |
| US-503 | As a tenant in a mobile-money market, I want to accept mobile money payments so that my customers can pay from their phones. | At least one mobile-money provider integrated. Payment status is confirmed by webhook and reconciled automatically. | P1 | 13 |
| US-504 | As a cashier, I want to open and close a shift with an opening float so that cash is counted at handover. | Shift opens with float count. Close requires counted cash. Shift cannot close while a sale is in progress. | P0 | 5 |
| US-505 | As a manager, I want a cash drawer reconciliation report showing expected vs counted cash so that discrepancies are visible. | Report lists opening float, cash sales, refunds, paid-outs and expected cash. Variance above threshold is flagged. | P0 | 5 |
| US-506 | As a manager, I want to record paid-outs and cash drops with a reason so that every movement of cash is traceable. | Paid-out requires reason and approver. Entries appear in the drawer report. | P0 | 3 |
| US-507 | As an owner, I want tenders to be settled to my accounts daily with a settlement summary so that I can reconcile with my bank. | Daily settlement report per gateway. Totals match gateway statements. | P1 | 8 |

### EP-06: Inventory Management

**Epic goal:** stock levels are accurate across stores, and the business knows what to reorder.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-601 | As a manager, I want stock levels per store and variant that update on every sale and refund so that I know what is on the shelf. | Stock decremented at sale, incremented at refund. Negative stock allowed only if the tenant enables it. | P1 | 8 |
| US-602 | As a manager, I want manual stock adjustments with a reason so that counts and damage are recorded. | Adjustment requires reason code. Full movement history is kept. | P1 | 3 |
| US-603 | As a manager, I want low-stock alerts with reorder points so that I never run out of best sellers. | Alert when stock falls below reorder point. Alert shown in dashboard and sent by email. | P1 | 5 |
| US-604 | As a manager, I want to create purchase orders to suppliers and receive stock against them so that deliveries are tracked. | PO lifecycle: draft, sent, partially received, received, closed. Receiving updates stock and cost. | P1 | 8 |
| US-605 | As a manager, I want stock counts (full or cycle counts) with variance reports so that I can correct inventory. | Count sheet can be printed or entered on a tablet. Variance report shows value impact. | P2 | 8 |
| US-606 | As an owner, I want stock transfers between stores so that I can rebalance inventory. | Transfer has dispatch and receive steps. In-transit stock is visible and not sellable. | P2 | 8 |

### EP-07: Customers & Loyalty

**Epic goal:** repeat customers are recognised, rewarded and contactable, within privacy rules.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-701 | As a cashier, I want to find or create a customer by phone or email during checkout so that I can attach the sale to them. | Search by phone, email or name. Quick-create requires only name and one contact. Duplicate detection warns before creating. | P1 | 5 |
| US-702 | As a manager, I want a customer purchase history view so that I can answer questions and handle returns. | Lists last sales, totals and average basket. Respects role permissions. | P1 | 3 |
| US-703 | As a business owner, I want a points-based loyalty programme so that customers return. | Points earned per currency unit, redeemable as discount. Earn and redeem rules configurable per tenant. | P1 | 8 |
| US-704 | As a customer, I want to consent to marketing and be able to withdraw that consent so that the business respects my choice. | Consent captured at sign-up and stored with timestamp. Withdrawal honoured in all outbound messaging. | P1 | 3 |
| US-705 | As a business owner, I want to send SMS or email campaigns to segments of customers so that I can drive repeat sales. | Segment builder by visit date and spend. Sends only to consenting customers. Delivery stats recorded. | P2 | 13 |

### EP-08: Reporting & Analytics

**Epic goal:** owners and managers see what is selling, what is profitable and where money is going, without exporting to a spreadsheet.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-801 | As an owner, I want a live dashboard of today's sales, transactions and average basket so that I know how the day is going. | Updates within 60 seconds. Filter by store. Data is tenant-scoped. | P0 | 5 |
| US-802 | As a manager, I want a sales report by product, category, staff and time period so that I can see what drives revenue. | Filters for date range, store and register. Exports to CSV and PDF. | P0 | 8 |
| US-803 | As an accountant, I want a tax report by rate and period so that I can file returns. | Totals per tax rate, taxable and tax amounts. Matches sum of receipts exactly. | P0 | 5 |
| US-804 | As an owner, I want gross profit reports using cost prices so that I know my real margins. | Margin per product and category. Cost changes do not restate past periods. | P1 | 8 |
| US-805 | As an owner, I want scheduled report emails so that I get the numbers without logging in. | Schedule by daily, weekly or monthly. PDF or CSV attachment. Unsubscribe link. | P2 | 5 |
| US-806 | As an owner, I want a cross-store comparison and forecast so that I can plan staffing and stock. | Compares stores on same metrics. Basic forecast from previous periods. | P2 | 13 |

### EP-09: Offline & Reliability

**Epic goal:** a till in a shop with unstable internet keeps selling and never loses a transaction.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-901 | As a cashier, I want to keep selling when the internet drops so that trade does not stop. | Till works offline for sales, refunds and tender capture using local storage. Status bar shows offline mode. | P0 | 13 |
| US-902 | As a manager, I want offline transactions to sync automatically when connectivity returns so that the back office stays accurate. | Sync queue with retries and exponential backoff. Idempotent sync: no duplicate sales. Conflict rules documented and tested. | P0 | 13 |
| US-903 | As a cashier, I want offline card payments to be handled safely so that no card sale is lost. | Offline card sales are stored as pending and only captured when the gateway is reachable, or limited by tenant policy. | P1 | 8 |
| US-904 | As an owner, I want a status page and alerts when a register has not synced for a set time so that I can act quickly. | Register heartbeat. Alert after configurable silence (default 30 minutes). | P1 | 3 |
| US-905 | As a platform admin, I want the checkout service to be deployed with zero downtime so that tenants never notice releases. | Blue-green or rolling deployments. Health checks gate traffic. | P0 | 8 |

### EP-10: Integrations

**Epic goal:** the POS fits into the wider toolset a business already uses, through a stable public API.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-1001 | As a developer at a tenant, I want a documented REST API with API keys scoped to one tenant so that I can build on top of the POS. | OpenAPI spec published. Keys can be scoped by permission and revoked. Rate limits per key. | P1 | 8 |
| US-1002 | As an owner, I want webhooks for sales, refunds and stock changes so that other systems stay in sync. | Subscriptions per event type. Signed payloads. Retries with back-off and a delivery log. | P1 | 8 |
| US-1003 | As an owner, I want exports to my accounting software (e.g. QuickBooks, Xero) so that bookkeeping is automatic. | Daily journal export mapped to chart of accounts. Idempotent posting. | P2 | 13 |
| US-1004 | As a retailer, I want to sync products and stock with my online store so that online and in-store stock match. | Two-way sync with at least one e-commerce platform (e.g. Shopify, WooCommerce). Conflict rule: POS wins on stock. | P2 | 13 |
| US-1005 | As a cashier, I want receipt printers, barcode scanners, cash drawers and customer displays to work without manual setup so that hardware is plug and play. | Supported hardware list. Drivers via a local helper app. Test print button. | P0 | 8 |

### EP-11: Subscription & Billing (SaaS)

**Epic goal:** we charge tenants reliably, and tenants can see and manage their plan.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-1101 | As a platform admin, I want to define plans (e.g. Starter, Growth, Enterprise) with limits on stores, registers and users so that pricing is clear. | Plan entity with feature flags and limits. Limits enforced at the API. | P0 | 5 |
| US-1102 | As a business owner, I want to subscribe and pay by card or local payment method so that my account is active. | Hosted checkout for subscription. Invoice generated per billing cycle. | P0 | 8 |
| US-1103 | As a business owner, I want a 14-day free trial without a card so that I can evaluate the product. | Trial starts at sign-up. Reminder emails at day 7, 12 and 14. Data kept for 30 days after trial ends. | P0 | 5 |
| US-1104 | As a business owner, I want to upgrade, downgrade or cancel my plan with prorated billing so that I only pay for what I use. | Proration calculated correctly. Downgrade blocked if usage exceeds new limits, with clear message. | P1 | 8 |
| US-1105 | As a platform admin, I want dunning (failed-payment retries and reminders) so that revenue is recovered. | Retry schedule configurable. Tenant suspended after final failure (links to US-105). | P1 | 5 |
| US-1106 | As a platform admin, I want MRR, churn and trial-conversion metrics so that I can run the business. | Metrics dashboard updated daily. Data reconciles with payment provider. | P1 | 5 |

### EP-12: Security, Compliance & Audit

**Epic goal:** the platform is trustworthy enough for businesses to store their sales and customer data with us.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-1201 | As a tenant owner, I want a complete audit log of who changed what and when so that I can investigate issues. | Logs for price changes, refunds, voids, discounts, role changes, settings changes. Immutable and searchable. | P0 | 8 |
| US-1202 | As a platform admin, I want all data encrypted in transit and at rest so that data is protected. | TLS 1.2+ everywhere. Encryption at rest for database and backups. Secrets in a managed vault. | P0 | 5 |
| US-1203 | As a business owner, I want backups with point-in-time recovery so that accidental deletes can be undone. | Point-in-time recovery of at least 7 days. Restore tested quarterly. | P0 | 5 |
| US-1204 | As a compliance officer, I want PCI DSS scope kept minimal by using hosted payment fields so that we do not store card data. | No card numbers stored or logged. Only tokens are stored. Annual SAQ A completed. | P0 | 5 |
| US-1205 | As a data subject, I want to request access or deletion of my personal data so that privacy laws are respected. | Request workflow for tenant admins. Deletion removes or anonymises customer data across systems within 30 days. | P1 | 8 |
| US-1206 | As a platform admin, I want automated security testing and dependency scanning in the pipeline so that vulnerabilities are caught before release. | SAST, dependency scan and secret scan run on every merge. Build fails on high-severity findings. | P0 | 3 |

### EP-13: Platform Operations & Support

**Epic goal:** our small team can support many tenants without losing track of any of them.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-1301 | As a support agent, I want an internal console to search tenants and see their status, plan and recent errors so that I can help quickly. | Search by name, domain, email. Shows plan, status, last login, last sync. Read-only by default. | P0 | 8 |
| US-1302 | As a support agent, I want to impersonate a tenant user with a logged and time-limited session so that I can reproduce problems. | Impersonation needs a reason. Tenant owner is notified. Session expires automatically. Every action is audited. | P1 | 8 |
| US-1303 | As an engineer, I want per-tenant metrics and error tracking so that I can spot issues before tenants report them. | Errors tagged with tenant ID. Dashboards for latency, error rate and sync backlog per tenant. | P0 | 5 |
| US-1304 | As a platform admin, I want feature flags per tenant so that we can roll out features gradually. | Flags can be set per tenant or per plan. Changes take effect without redeploy. | P1 | 5 |
| US-1305 | As a platform admin, I want in-app help and a knowledge base so that tenants can self-serve. | Help centre searchable from within the app. Context links on key screens. | P2 | 5 |

### EP-14: Multi-Store & Enterprise

**Epic goal:** chains and franchises can run many locations with central control and local freedom.

| ID | User story | Acceptance criteria | Priority | Points |
|---|---|---|---|---|
| US-1401 | As a chain owner, I want a head-office view across all stores so that I can compare performance in real time. | Store switcher and consolidated view. Permissions limit what each manager sees. | P2 | 8 |
| US-1402 | As a franchise owner, I want central control of price and menu with local overrides so that brand consistency is maintained. | Global catalog with per-store overrides. Overrides are visible and auditable. | P2 | 13 |
| US-1403 | As an enterprise customer, I want SSO (SAML or OIDC) with my identity provider so that staff access is centrally managed. | SSO login with JIT provisioning. Role mapping from IdP groups. | P2 | 13 |
| US-1404 | As an enterprise customer, I want a dedicated data region for my tenant so that data residency rules are met. | Tenant can be pinned to a region at creation. Backups stay in region. | P2 | 13 |

---

## 6. Product Backlog (Ranked)

This is the single ordered list the team pulls from. Items at the top are built first. Rank changes only through the product owner.

| Rank | ID | Item | Epic | Priority | Points |
|---|---|---|---|---|---|
| 1 | US-103 | Tenant data isolation (RLS + tests) | EP-01 | P0 | 13 |
| 2 | US-101 | Tenant sign-up with email verification | EP-01 | P0 | 5 |
| 3 | US-202 | Predefined roles with server-side permissions | EP-02 | P0 | 5 |
| 4 | US-201 | Staff invitations | EP-02 | P0 | 5 |
| 5 | US-102 | Guided setup wizard | EP-01 | P0 | 8 |
| 6 | US-104 | Business profile and receipt settings | EP-01 | P0 | 3 |
| 7 | US-301 | Stores and registers | EP-03 | P0 | 5 |
| 8 | US-302 | Products with SKU and barcode | EP-03 | P0 | 5 |
| 9 | US-303 | Product variants | EP-03 | P0 | 8 |
| 10 | US-307 | Tax rules | EP-03 | P0 | 8 |
| 11 | US-304 | CSV product import | EP-03 | P0 | 8 |
| 12 | US-204 | PIN login at shared till | EP-02 | P0 | 5 |
| 13 | US-401 | Add items by scan, tile or search | EP-04 | P0 | 8 |
| 14 | US-402 | Live basket totals | EP-04 | P0 | 3 |
| 15 | US-501 | Cash, card and manual tenders | EP-05 | P0 | 5 |
| 16 | US-502 | Card payments via gateway | EP-05 | P0 | 13 |
| 17 | US-504 | Shift open and close | EP-05 | P0 | 5 |
| 18 | US-403 | Discounts with approval limits | EP-04 | P0 | 5 |
| 19 | US-205 | Manager PIN approvals | EP-02 | P0 | 5 |
| 20 | US-406 | Void sale | EP-04 | P0 | 3 |
| 21 | US-405 | Refunds against original receipt | EP-04 | P0 | 8 |
| 22 | US-407 | Receipts (thermal, PDF, email/SMS) | EP-04 | P0 | 8 |
| 23 | US-404 | Hold and recall basket | EP-04 | P0 | 3 |
| 24 | US-506 | Paid-outs and cash drops | EP-05 | P0 | 3 |
| 25 | US-505 | Cash drawer reconciliation | EP-05 | P0 | 5 |
| 26 | US-1005 | Hardware plug and play | EP-10 | P0 | 8 |
| 27 | US-901 | Offline selling | EP-09 | P0 | 13 |
| 28 | US-902 | Offline sync with idempotency | EP-09 | P0 | 13 |
| 29 | US-905 | Zero-downtime deployments | EP-09 | P0 | 8 |
| 30 | US-801 | Live sales dashboard | EP-08 | P0 | 5 |
| 31 | US-802 | Sales reports with export | EP-08 | P0 | 8 |
| 32 | US-803 | Tax report | EP-08 | P0 | 5 |
| 33 | US-1101 | Plans and limits | EP-11 | P0 | 5 |
| 34 | US-1102 | Subscription checkout | EP-11 | P0 | 8 |
| 35 | US-1103 | 14-day free trial | EP-11 | P0 | 5 |
| 36 | US-1201 | Audit log | EP-12 | P0 | 8 |
| 37 | US-1202 | Encryption in transit and at rest | EP-12 | P0 | 5 |
| 38 | US-1203 | Backups and point-in-time recovery | EP-12 | P0 | 5 |
| 39 | US-1204 | PCI scope minimisation | EP-12 | P0 | 5 |
| 40 | US-1206 | Security scanning in pipeline | EP-12 | P0 | 3 |
| 41 | US-105 | Suspend and reactivate tenant | EP-01 | P0 | 5 |
| 42 | US-1301 | Internal tenant console | EP-13 | P0 | 8 |
| 43 | US-1303 | Per-tenant metrics and errors | EP-13 | P0 | 5 |
| 44 | US-206 | Owner and manager MFA | EP-02 | P1 | 5 |
| 45 | US-207 | Session timeout and revocation | EP-02 | P1 | 3 |
| 46 | US-203 | Custom roles | EP-02 | P1 | 5 |
| 47 | US-601 | Stock per store and variant | EP-06 | P1 | 8 |
| 48 | US-602 | Stock adjustments | EP-06 | P1 | 3 |
| 49 | US-603 | Low-stock alerts | EP-06 | P1 | 5 |
| 50 | US-604 | Purchase orders and receiving | EP-06 | P1 | 8 |
| 51 | US-306 | Price lists | EP-03 | P1 | 5 |
| 52 | US-305 | Modifiers | EP-03 | P1 | 8 |
| 53 | US-408 | Split bills | EP-04 | P1 | 5 |
| 54 | US-409 | Restaurant table orders | EP-04 | P1 | 13 |
| 55 | US-503 | Mobile money payments | EP-05 | P1 | 13 |
| 56 | US-507 | Daily settlement reports | EP-05 | P1 | 8 |
| 57 | US-804 | Gross profit reports | EP-08 | P1 | 8 |
| 58 | US-701 | Customer lookup at checkout | EP-07 | P1 | 5 |
| 59 | US-702 | Customer history | EP-07 | P1 | 3 |
| 60 | US-703 | Loyalty points | EP-07 | P1 | 8 |
| 61 | US-704 | Marketing consent | EP-07 | P1 | 3 |
| 62 | US-903 | Offline card handling | EP-09 | P1 | 8 |
| 63 | US-904 | Register silence alerts | EP-09 | P1 | 3 |
| 64 | US-1001 | Public REST API and API keys | EP-10 | P1 | 8 |
| 65 | US-1002 | Webhooks | EP-10 | P1 | 8 |
| 66 | US-1104 | Upgrade, downgrade, proration | EP-11 | P1 | 8 |
| 67 | US-1105 | Dunning | EP-11 | P1 | 5 |
| 68 | US-1106 | SaaS metrics | EP-11 | P1 | 5 |
| 69 | US-1205 | Personal data requests | EP-12 | P1 | 8 |
| 70 | US-1302 | Audited tenant impersonation | EP-13 | P1 | 8 |
| 71 | US-1304 | Feature flags | EP-13 | P1 | 5 |
| 72 | US-106 | Data export and account closure | EP-01 | P1 | 8 |
| 73 | US-805 | Scheduled reports | EP-08 | P2 | 5 |
| 74 | US-605 | Stock counts | EP-06 | P2 | 8 |
| 75 | US-606 | Stock transfers | EP-06 | P2 | 8 |
| 76 | US-705 | Marketing campaigns | EP-07 | P2 | 13 |
| 77 | US-806 | Cross-store analytics and forecast | EP-08 | P2 | 13 |
| 78 | US-1003 | Accounting export | EP-10 | P2 | 13 |
| 79 | US-1004 | E-commerce sync | EP-10 | P2 | 13 |
| 80 | US-107 | Custom domains | EP-01 | P2 | 5 |
| 81 | US-1305 | In-app help centre | EP-13 | P2 | 5 |
| 82 | US-1401 | Head-office view | EP-14 | P2 | 8 |
| 83 | US-1402 | Franchise catalog overrides | EP-14 | P2 | 13 |
| 84 | US-1403 | SSO for enterprise | EP-14 | P2 | 13 |
| 85 | US-1404 | Regional data residency | EP-14 | P2 | 13 |

**Technical enablers** (not user-facing, but required; tracked as backlog items so they are not forgotten):

| ID | Enabler | Why it matters | Points |
|---|---|---|---|
| TE-01 | Spike: tenant isolation strategy (shared schema + RLS vs schema-per-tenant vs database-per-tenant) | Decision drives cost, migrations and enterprise sales. Make it a recorded decision (ADR) before US-103. | 3 |
| TE-02 | Event-based sales ledger (append-only) | Guarantees audit, offline sync and reporting all read the same truth. | 8 |
| TE-03 | Idempotency keys on all write APIs | Prevents duplicate sales on retries and offline sync. | 5 |
| TE-04 | Tenant-aware caching and rate limiting | Stops one busy tenant from slowing others (noisy neighbour). | 5 |
| TE-05 | Automated load test of checkout at 10x expected peak | Confirms the 20-second checkout target holds under load. | 5 |
| TE-06 | Local-first data model for the till app | Required by US-901 and US-902. | 8 |

---

## 7. Release Plan

| Release | Goal | Includes | Exit criteria |
|---|---|---|---|
| **MVP (Alpha)** | One real tenant selling in production with internal support | All P0 items in the ranked list (ranks 1 to 43) | 3 pilot businesses for 30 days with zero data loss and zero tenant isolation incidents |
| **R1 (Beta, public)** | Open sign-up with self-serve onboarding | P1 items for auth, inventory basics, loyalty, API | Trial-to-paid conversion measured; checkout target met under load test |
| **R2 (Growth)** | Verticals and integrations | Restaurant tables, mobile money, accounting export, e-commerce sync, advanced reports | Two vertical packs live (retail and food service) |
| **R3 (Enterprise)** | Chains and franchises | EP-14, SSO, data residency, advanced forecasting | First enterprise contract signed |

---

## 8. Definition of Ready and Definition of Done

**Definition of Ready** (a story can be pulled into a sprint only when):
- It has a user story statement and at least three acceptance criteria.
- Its tenant impact is stated (which tenants see it, what isolation rules apply).
- Its dependencies are resolved or named.
- Design for the affected screens is agreed (including the cashier flow for till screens).
- It is estimated.

**Definition of Done** (a story is done only when):
- Code is reviewed by one other engineer.
- Automated tests cover the acceptance criteria, including a cross-tenant test for any tenant-owned data.
- Permissions are enforced on the server and covered by tests.
- Audit events are emitted for any money, stock or permission change.
- Works offline if it is a till feature (or the offline gap is explicitly accepted).
- Metrics and logs include the tenant ID.
- Documentation or help text is updated.
- Passes the security scan with no high-severity findings.

---

## 9. Assumptions and Open Questions

These need answers before the related stories are started.

1. **Target markets and currencies.** Which countries launch first? This decides tax rules, payment providers and mobile-money integrations (US-503). *Assumption: one launch market, multi-currency support built in from day one.*
2. **Hardware.** Which receipt printers, scanners and tills are supported at launch? *Assumption: browser-based POS on tablets or PCs, plus ESC/POS printers and USB barcode scanners.*
3. **Payment provider.** Which card gateway and which mobile-money provider? This affects US-502 and US-503 scope and cost.
4. **Offline card policy.** Should offline card sales be allowed at all, and up to what amount? (US-903)
5. **Pricing.** Per tenant, per register, per transaction, or a mix? This shapes US-1101.
6. **Verticals.** Is the MVP generic retail, or does it target one vertical first (e.g. restaurants or pharmacies)? A vertical-first MVP is usually faster to sell.
7. **Compliance.** Which data protection laws apply to our tenants' customers (e.g. GDPR, local data protection acts)? This affects US-704 and US-1205.
8. **Team size and sprint length.** The velocity numbers in this document assume a team that completes about 40 to 50 story points per two-week sprint. Replace with measured velocity after two sprints.

---

## 10. Suggested First Sprints

| Sprint | Focus | Stories |
|---|---|---|
| Sprint 0 (1 week) | Decisions and foundations | TE-01, TE-06 spike, CI pipeline (US-1206), local dev environment |
| Sprint 1 | Tenant and identity foundation | US-103, US-101, US-201, US-202 |
| Sprint 2 | Onboarding and catalog | US-102, US-104, US-301, US-302 |
| Sprint 3 | Catalog depth and PIN login | US-303, US-307, US-304, US-204 |
| Sprint 4 | First sale end to end | US-401, US-402, US-501, US-407 |
| Sprint 5 | Payments and shifts | US-502, US-504, US-505, US-506 |
| Sprint 6 | Returns and approvals | US-403, US-205, US-405, US-406, US-404 |
| Sprint 7 | Offline mode (first slice) | US-901, TE-03 |
| Sprint 8 | Offline sync and hardware | US-902, US-1005 |
| Sprint 9 | Reporting and billing | US-801, US-802, US-803, US-1101, US-1102, US-1103 |
| Sprint 10 | Hardening for pilot | US-1201, US-1202, US-1203, US-1204, US-1301, US-1303, US-105, TE-05 |

Pilot launch follows Sprint 10 once the MVP exit criteria in section 7 are met.
