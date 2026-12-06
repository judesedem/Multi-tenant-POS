-- F10 (docs/failure-analysis.md): an approved card payment that no sale used
-- is claimed ('refunding') before it is refunded. A sale can then never take
-- a payment that is being given back, and two runs never refund one twice.
ALTER TABLE card_payment_intents DROP CONSTRAINT card_payment_intents_status_check;
ALTER TABLE card_payment_intents ADD CONSTRAINT card_payment_intents_status_check
  CHECK (status IN ('processing', 'succeeded', 'failed', 'canceled', 'refunding', 'refunded'));
