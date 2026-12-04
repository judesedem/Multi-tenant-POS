# PCI DSS scope: SAQ A

TillCloud is designed so that card data never enters its systems. This lets TillCloud, and the businesses using it, qualify for PCI DSS **Self-Assessment Questionnaire A**: all cardholder-data functions are outsourced to a PCI DSS validated third party, the payment gateway.

This document records how scope is kept minimal, and how the annual assessment is done.

## How card data flows

| Step | Where card data is | TillCloud sees |
|---|---|---|
| Customer taps, inserts or swipes the card | Gateway terminal (Stripe Terminal reader, P2PE) | Nothing |
| Terminal sends the encrypted card to the gateway | Gateway | Nothing |
| Gateway approves or declines | Gateway | A signed webhook with the payment intent id (`pi_…`), the status, the card brand, the last four digits and a payment method token (`pm_…`) |
| Sale is recorded | TillCloud database | Intent id, brand, last four digits |

- There is no screen in TillCloud where a card number can be typed.
- Card-not-present payments, if ever added, must use the gateway's hosted payment fields (an iframe served by the gateway), so the number goes straight from the customer's browser to the gateway.

## Safety nets in the code

- `src/pci.js` `refuseCardNumbers`: every API request is checked before it reaches a handler. Any field holding a 13–19 digit number with a card-scheme prefix and a valid Luhn check digit is refused with HTTP 400 and never stored. The only exceptions are fields that are long numbers by nature, such as phone numbers and barcodes. For product imports, every column except the barcode column is checked.
- `installLogRedaction`: everything written to the logs is masked to the first six and last four digits.
- The database stores only gateway references (`card_payment_intents.gateway_ref`, `payment_method`). `card_last4` is constrained to four digits.
- Tests (`card numbers` in `test/api.test.js`) enter card numbers in sales, customers, products and notes. They check that each is refused, that no card number exists anywhere in the database afterwards, and that log output is masked.

## Annual assessment

1. Download the current SAQ A from the PCI Security Standards Council.
2. Confirm that the payment gateway's Attestation of Compliance (AOC) is current, and store it with the evidence.
3. Re-check the data flow above against the code. Any new payment screen is a change in scope.
4. Answer the questionnaire, then have it signed by the responsible officer.
5. Record it in the platform console under **Compliance**, with a link to the signed document. The console shows the assessment as overdue 365 days after the last one.
