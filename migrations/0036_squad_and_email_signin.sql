-- Squad replaces Paystack as the card gateway, and staff can sign in with a
-- code emailed to them instead of a password.

-- The privacy page named the old provider.
UPDATE content_pages
   SET body = REPLACE(body, 'our payment provider (Paystack)', 'our payment provider (Squad, by GTCO)')
 WHERE slug = 'privacy';

-- A staff account's email address: where its sign-in codes go. Optional — an
-- account without one signs in with its password as before. Unique where set,
-- so a code can never be ambiguous about whose account it opens.
ALTER TABLE admin_users ADD COLUMN email TEXT;
CREATE UNIQUE INDEX idx_admin_users_email ON admin_users(email) WHERE email IS NOT NULL;

-- One-time sign-in codes. Only a hash of the code is kept (keyed with the
-- token secret, so a copy of the database can't be used to brute-force the six
-- digits offline). A code lives ten minutes, survives five wrong guesses, and
-- is spent on first use; asking for a new one retires any older one.
CREATE TABLE admin_login_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  -- What the email provider said when the code was sent — readable in the
  -- admin, so a code that never arrived can be explained.
  delivery TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_admin_login_codes_email ON admin_login_codes(email, created_at);
