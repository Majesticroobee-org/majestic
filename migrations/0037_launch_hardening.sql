-- Launch hardening: what a crowd of simultaneous checkouts needs.

-- 1. Order numbers from one atomic counter. They used to be "highest so far
--    plus one", read and then written — two checkouts in the same instant got
--    the same number and one of them failed. The counter starts where the
--    orders already are.
CREATE TABLE IF NOT EXISTS counters (
  k TEXT PRIMARY KEY,
  v INTEGER NOT NULL
);
INSERT INTO counters (k, v)
SELECT 'order_no', COALESCE(MAX(CAST(substr(no, 4) AS INTEGER)), 10000)
  FROM orders
 WHERE substr(no, 4) GLOB '[0-9]*' AND substr(no, 4) NOT GLOB '*[^0-9]*'
ON CONFLICT(k) DO NOTHING;

-- 2. Stock can't be sold below zero. Placing an order checks stock and then
--    takes it, and two shoppers buying the last bottle at the same moment both
--    passed the check; the take was clamped at zero, so the shop sold a bottle
--    it didn't have. Now a take that would go negative aborts the order's whole
--    write (the shopper is told it has just sold out) — and only a *take*:
--    putting stock back is never refused, whatever the shelf says.
UPDATE stock SET qty = 0 WHERE qty < 0;
CREATE TRIGGER IF NOT EXISTS stock_never_oversold
BEFORE UPDATE OF qty ON stock
WHEN NEW.qty < 0 AND NEW.qty < OLD.qty
BEGIN
  SELECT RAISE(ABORT, 'out_of_stock');
END;

-- 3. A customer's email is confirmed before their order history and reward
--    codes are attached to their account. Registering used to be enough —
--    anyone could sign up with someone else's address and read that person's
--    orders and spend their reward codes. The link is single-use, kept only as
--    a hash, and lasts a day.
CREATE TABLE IF NOT EXISTS email_verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_email_verifications_customer ON email_verifications(customer_id);
