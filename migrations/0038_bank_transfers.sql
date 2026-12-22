-- Bank transfers, end to end: the shopper is told what to pay, where and by
-- when; says when they have paid; and staff confirm the money before the order
-- counts as confirmed. The rules live in worker/transfers.js.

-- The secret in an order's own payment link, /pay/<token>, sent to the buyer.
ALTER TABLE orders ADD COLUMN pay_token TEXT;
-- "I have made this transfer": when, and the name on the account it came from.
-- An order with a claim is never cancelled by the clock.
ALTER TABLE orders ADD COLUMN claimed_at TEXT;
ALTER TABLE orders ADD COLUMN claim_name TEXT NOT NULL DEFAULT '';
-- When staff were last chased about a claim nobody has answered.
ALTER TABLE orders ADD COLUMN claim_nudged_at TEXT;
-- Staff looked and the money wasn't there (or was short).
ALTER TABLE orders ADD COLUMN claim_rejected_at TEXT;
-- Naira already received towards a part-paid order.
ALTER TABLE orders ADD COLUMN pay_received INTEGER NOT NULL DEFAULT 0;
-- How many deadline reminders the shopper has had (0, 1 or 2).
ALTER TABLE orders ADD COLUMN pay_reminded INTEGER NOT NULL DEFAULT 0;
-- Which member of staff confirmed the money.
ALTER TABLE orders ADD COLUMN paid_by TEXT;
-- Money that needs a person to decide: a card charge for the wrong amount, a
-- second payment, a paid order that was cancelled. Empty when there is nothing.
ALTER TABLE orders ADD COLUMN pay_review TEXT;

UPDATE orders SET pay_token = lower(hex(randomblob(20))) WHERE pay_token IS NULL;
CREATE UNIQUE INDEX idx_orders_pay_token ON orders(pay_token) WHERE pay_token IS NOT NULL;
CREATE INDEX idx_orders_pay_status ON orders(pay_status, status);

-- The emails. Each has a row so it shows under Admin → Integrations, can be
-- switched off there, and is retried like every other email. Their wording
-- carries amounts, dates and account details, so it is composed in
-- worker/transfers.js; the text here says what each one is.
INSERT OR IGNORE INTO automations (id, name, trigger, action, template_title, template_body, delay_minutes, enabled) VALUES
  ('transfer_details',   'Bank transfer: how to pay and by when',            'transfer', 'email', 'Make your transfer to confirm your order', 'Sent when an order is placed.', 0, 1),
  ('transfer_reminder',  'Bank transfer: deadline reminders',                'transfer', 'email', 'Your transfer is due soon', 'Sent a day before the deadline, and again three hours before.', 0, 1),
  ('transfer_claimed',   'Bank transfer: "we''re checking" to the customer', 'transfer', 'email', 'We''re checking for your transfer', 'Sent when the customer says they have paid.', 0, 1),
  ('transfer_confirmed', 'Bank transfer: payment confirmed',                 'transfer', 'email', 'Payment received, order confirmed', 'Sent when staff confirm the money.', 0, 1),
  ('transfer_missing',   'Bank transfer: not found or short',                'transfer', 'email', 'We haven''t found your transfer yet', 'Sent when staff can''t find the money, or it is short.', 0, 1),
  ('order_expired',      'Unpaid order cancelled',                           'transfer', 'email', 'Your order was cancelled', 'Sent when the payment deadline passes.', 0, 1),
  ('staff_payment',      'Staff: payment to confirm',                        'transfer', 'email', 'A payment needs confirming', 'Sent to the people who confirm payments.', 0, 1);
