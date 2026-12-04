-- US-1305: in-app help centre. Articles are platform content (no tenant),
-- written by platform admins, searchable by everyone signed in. Each article
-- names the screens it helps with, so every screen can link to its help.

CREATE TABLE help_articles (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,80}$'),
  title         text NOT NULL,
  summary       text NOT NULL DEFAULT '',
  body          text NOT NULL,                         -- light markdown: ## headings, - lists, **bold**, `code`
  contexts      text[] NOT NULL DEFAULT '{}',          -- app screens it belongs to, e.g. {pos,shift}
  published     boolean NOT NULL DEFAULT true,
  helpful_yes   integer NOT NULL DEFAULT 0,
  helpful_no    integer NOT NULL DEFAULT 0,
  views         integer NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    text NOT NULL DEFAULT '',
  search        tsvector GENERATED ALWAYS AS (
                  setweight(to_tsvector('english', title), 'A') || setweight(to_tsvector('english', summary), 'B')
                  || setweight(to_tsvector('english', body), 'C')) STORED
);
CREATE INDEX help_articles_search ON help_articles USING gin (search);
CREATE INDEX help_articles_contexts ON help_articles USING gin (contexts);

INSERT INTO help_articles (slug, title, summary, contexts, body) VALUES
('first-sale', 'Ring up your first sale', 'Add items, take payment and print or send the receipt.', '{pos}',
'## Before you start
Open a shift on this register (Shift → Open shift) with the cash in the drawer.

## Selling
- Tap products, or scan a barcode, to add them to the basket.
- Tap a line to change the quantity or give a discount. Large discounts need a manager PIN.
- Press **Pay**, choose cash, card, mobile money or split the payment.
- Cash shows the change to give. The receipt can be printed, emailed or sent by SMS.

## No internet?
Keep selling. Sales are kept on the device and sent when the connection is back; the top bar shows how many are waiting.'),
('refunds', 'Refund or exchange a sale', 'Find the sale, choose the items, and decide whether they go back on the shelf.', '{pos,sales}',
'## Refunding
- Open **Sales**, find the receipt (search by number, date or customer) and press **Refund**.
- Choose the items and quantities. Tick **Return to stock** unless the goods are damaged.
- Refund in the original payment method where possible. Cashiers need a manager PIN.

Refunds appear in reports as negative sales on the day they happen.'),
('shifts-cash-up', 'Open and close a shift (cash up)', 'Count the float in, count the drawer out, and explain any difference.', '{shift,pos}',
'## Opening
Count the float and enter it. Only one shift can be open per register.

## During the shift
Record cash taken out (e.g. to the bank) or put in, with a reason.

## Closing
Count the drawer by note and coin. TillCloud shows what it expected; a difference over the business''s limit needs a note and a manager.'),
('products-and-variants', 'Products, variants and prices', 'Add products one by one or import a CSV, with sizes and colours as variants.', '{products}',
'## Adding products
Name, price, SKU and (optionally) barcode, category and tax rate. Cost is used for profit reports.

## Variants
Give a product variants (e.g. Small, Large). Each variant has its own SKU, price and stock.

## Importing
Products → Import accepts a CSV with name, sku, price, cost, category, barcode and opening_stock.'),
('stock-adjustments', 'Track stock and make adjustments', 'Stock on hand per store, low stock alerts, deliveries, damage and loss.', '{inventory}',
'## Stock on hand
Inventory shows each store''s quantities. Set a **reorder point** to be warned when an item runs low.

## Adjusting
Use **Adjust** to record a delivery, damage, loss, a return to the supplier, or to set the counted quantity. Every change is kept in the item''s history.'),
('stock-counts', 'Do a stock count', 'Full or cycle counts, blind counting, count sheets and the variance report.', '{stock-counts,inventory}',
'## Starting a count
Inventory → Stock counts → **Start a count**. A full count covers every stocked product; a cycle count covers one category.
Blind counts hide the expected quantity so counters are not influenced.

## Counting
Scan items (each scan adds one) or type the quantity. You can also print a **count sheet** and enter the numbers afterwards.
Sales made during the count do not show as differences.

## Finishing
Check the **variance report** (shrinkage, overage and their value at cost), then **Complete** to correct stock.'),
('stock-transfers', 'Move stock between stores', 'Dispatch from one store, receive at the other; stock in transit cannot be sold.', '{stock-transfers,inventory}',
'## Sending
Inventory → Transfers → **New transfer**, choose the stores and products, then **Dispatch**. The stock leaves the sending store.

## Receiving
At the other store open the transfer and press **Receive**. Enter what actually arrived; if something is missing, say what happened.
Until it is received, the stock shows as in transit and cannot be sold anywhere.'),
('purchase-orders', 'Order from suppliers', 'Purchase orders from draft to received, and ordering what is running low.', '{purchasing,inventory}',
'## Ordering
Purchasing → New order, or **Order low stock** to draft one from items at their reorder point. Send it to the supplier by email.

## Receiving
Receive all or part of an order. Stock goes up and the product cost is updated to the weighted average.'),
('customers-loyalty', 'Customers and loyalty points', 'Attach customers to sales, earn and redeem points, and record marketing consent.', '{customers,pos}',
'## At the till
Search by phone, email or name, or add a new customer with a name and one contact.

## Points
Customers earn points per amount spent and can redeem them as a discount. Set the rates in Settings → Loyalty.

## Consent
Only customers who agreed to marketing receive campaigns. Consent and its withdrawal are recorded with the date.'),
('campaigns', 'Send an email or SMS campaign', 'Choose who to reach by last visit and spend, write the message and follow the results.', '{campaigns,customers}',
'## Who
Build a segment: visited in the last N days, not visited for N days, spent at least or at most an amount, a number of visits.
The preview shows who will get it and who is left out for lack of consent or contact details.

## What
Write the message with **{{first_name}}**, **{{points}}** and **{{business}}**. Every message includes an opt-out link.

## Results
Delivered, failed, unsubscribed, and how many customers came back within 14 days.'),
('reports-overview', 'Understand your reports', 'Sales, profit, tax and payments by day, product, category, store or cashier.', '{reports}',
'## Choosing a report
Pick the dates, the store and how to group: by day, product, category, store, cashier or payment method. Download any report as CSV.

## Profit
Gross profit uses the cost recorded on each sale, so later cost changes do not rewrite the past.

## Scheduled emails
Have a report emailed daily, weekly or monthly as PDF or CSV (Reports → Scheduled emails).'),
('forecast', 'Compare stores and plan ahead', 'Store comparison, the sales forecast, staffing guide and stock cover.', '{analytics,reports}',
'## Comparing stores
Every store on the same measures, with the change against the previous period of the same length.

## Forecast
Built from the same weekday over the last 8 weeks, recent weeks counting more, adjusted for the recent trend. **Accuracy last week** shows how close it was.

## Staffing and stock
The staffing guide shows people needed per hour; stock cover shows which products will run out and what to order.'),
('staff-roles', 'Staff, roles and PINs', 'Invite staff, choose what they can do, and switch users at the till with a PIN.', '{staff,settings}',
'## Roles
Owner, manager, cashier and accountant come ready; create custom roles with exactly the permissions needed.

## PINs
Each staff member has a PIN to switch user at a shared till. Managers approve large discounts and refunds with their PIN.'),
('accounting-export', 'Send sales to Xero or QuickBooks', 'Map your accounts, connect, and post each day''s journal automatically.', '{settings}',
'## Mapping
Settings → Accounting: enter your account codes for takings, sales, tax, cost of goods and inventory.

## Posting
Connect Xero or QuickBooks and post by hand or automatically each night. A day is never posted twice; if it changes later, only the difference is posted.'),
('online-store', 'Connect your online store', 'Keep products, prices and stock in step with Shopify.', '{settings,inventory}',
'## How it works
Products and prices sync both ways. If the same product was changed in both places, the POS wins.
Stock always follows the POS: online orders come off the chosen store''s stock and the shop is updated to match.'),
('offline-mode', 'Working without internet', 'What still works offline and how sales are synced.', '{pos,settings}',
'## Offline
The till keeps selling with cash and card. Sales are stored on the device and sent automatically when the connection is back.
Settings → This device shows anything still waiting, and any sale that could not be sent with the reason.');
