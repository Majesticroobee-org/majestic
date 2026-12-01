// Staff sign-in by emailed code.
//
// A staff member types their email address; if it is one the shop has
// authorised, a six-digit code is emailed to it; typing the code back signs
// them in. No password to remember, none to forget — which is the point: a
// forgotten master passphrase is otherwise a locked shop.
//
// Who may sign in this way:
//
//   STAFF_EMAILS   a Worker secret, comma-separated — the owners. Each signs in
//                  as a super admin (the same powers as the master passphrase).
//                  A secret rather than a database row, so it survives anything
//                  that happens to the database, and rather than a file in the
//                  repository, because the repository is public.
//   admin_users    any active staff account with an email address set (Admin →
//                  Team). Signs in as that account — its own role and store —
//                  and still asks for its 2FA code if it has 2FA on.
//
// The rules that keep it as strong as a password:
//
//   - The answer to "send me a code" is the same whether or not the address is
//     authorised, so the form can't be used to discover who works here.
//   - A code is six random digits, lives ten minutes, is spent on first use,
//     and dies after five wrong guesses. Asking again retires the old one.
//   - Requests and guesses are both throttled (worker/ratelimit.js), per
//     address and per IP, and an address gets at most five codes per quarter
//     hour however many IPs ask — so nobody can flood a staff inbox.
//   - Only an HMAC of the code is stored, keyed with ADMIN_TOKEN_SECRET.
//
// Email goes through Resend (worker/email.js). With no email provider set up
// the option is simply not offered on the sign-in page.

import { issueToken, totpVerify } from "./util.js";
import { clientIp, loginBuckets, checkThrottle, recordFailure, clearFailures, lockedMessage } from "./ratelimit.js";
import { emailConfig, sendEmail } from "./email.js";

export const CODE_MINUTES = 10;
export const MAX_GUESSES = 5;
export const MAX_CODES_PER_WINDOW = 5;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const cleanEmail = (s) => String(s || "").trim().toLowerCase().slice(0, 200);

/** The owner addresses from the STAFF_EMAILS secret. */
export function ownerEmails(env) {
  return String(env.STAFF_EMAILS || "")
    .split(/[\s,;]+/)
    .map(cleanEmail)
    .filter((e) => EMAIL_RE.test(e));
}

export function emailSignInAvailable(env) {
  return emailConfig(env).connected && !!env.ADMIN_TOKEN_SECRET;
}

// Six digits, uniformly — rejection sampling, so no code is likelier than
// another the way `n % 1000000` would make it.
export function newCode() {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / 1000000) * 1000000;
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return String(buf[0] % 1000000).padStart(6, "0");
  }
}

export async function codeHash(secret, email, code) {
  const te = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", te.encode(String(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, te.encode(`staff-code:${email}:${code}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sameString(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Who an address signs in as, or null if it isn't authorised. */
export async function whoIs(env, email) {
  if (!email) return null;
  if (ownerEmails(env).includes(email)) return { owner: true, email };
  const u = await env.DB.prepare("SELECT * FROM admin_users WHERE email=? AND active=1").bind(email).first();
  return u ? { owner: false, email, user: u } : null;
}

const SENT = "If that address is on the staff list, a sign-in code is on its way. It works for 10 minutes.";

/** POST /api/admin/login/code — ask for a code. */
export async function requestCode(c) {
  const env = c.env;
  const db = env.DB;
  if (!emailSignInAvailable(env)) {
    return c.json({ error: "Email sign-in isn't switched on yet — the shop's email service isn't connected. Use your password." }, 503);
  }
  const body = await c.req.json().catch(() => ({}));
  const email = cleanEmail(body.email);
  if (!EMAIL_RE.test(email)) return c.json({ error: "Enter your email address." }, 400);

  // Each request is counted like an attempt, so the form can't be used to
  // send a stream of emails.
  const buckets = loginBuckets("admincode-req", clientIp(c.req), email);
  const gate = await checkThrottle(db, buckets);
  if (!gate.ok) return c.json({ error: lockedMessage(gate.retryAfter) }, 429, { "retry-after": String(gate.retryAfter) });
  await recordFailure(db, buckets);

  const who = await whoIs(env, email);
  if (!who) return c.json({ ok: true, message: SENT });

  // However many IPs ask, one address gets a handful of codes per window.
  const recent = await db
    .prepare("SELECT COUNT(*) AS n FROM admin_login_codes WHERE email=? AND created_at > datetime('now', '-15 minutes')")
    .bind(email).first();
  if (recent && recent.n >= MAX_CODES_PER_WINDOW) return c.json({ ok: true, message: SENT });

  const code = newCode();
  await db.batch([
    db.prepare("UPDATE admin_login_codes SET used_at=datetime('now') WHERE email=? AND used_at IS NULL").bind(email),
    db.prepare("INSERT INTO admin_login_codes (email, code_hash, expires_at) VALUES (?, ?, datetime('now', ?))")
      .bind(email, await codeHash(env.ADMIN_TOKEN_SECRET, email, code), `+${CODE_MINUTES} minutes`),
  ]);
  const name = who.owner ? "" : ` ${String(who.user.name || "").split(/\s+/)[0]}`;
  const sent = await sendEmail(env, {
    to: email,
    subject: `${code} is your sign-in code`,
    text: `Hi${name},\n\nYour code for signing in to the Majestic Roobee admin is:\n\n${code}\n\nIt works once, for the next ${CODE_MINUTES} minutes.\n\nIf you didn't ask for it, you can ignore this email — nobody can sign in without the code.`,
    tags: ["staff_signin"],
  });
  await db.prepare("UPDATE admin_login_codes SET delivery=? WHERE email=? AND used_at IS NULL")
    .bind(sent.sent ? "sent" : String(sent.detail || "not sent").slice(0, 240), email).run();
  if (!sent.sent) console.error("staff sign-in code not delivered:", sent.detail);
  return c.json({ ok: true, message: SENT });
}

/** POST /api/admin/login/code/verify — trade a code for a session. */
export async function verifyCode(c) {
  const env = c.env;
  const db = env.DB;
  if (!emailSignInAvailable(env)) return c.json({ error: "Email sign-in isn't switched on." }, 503);
  const body = await c.req.json().catch(() => ({}));
  const email = cleanEmail(body.email);
  const code = String(body.code || "").replace(/\D/g, "");
  const wrong = () => c.json({ error: "That code isn't right, or it has expired. Ask for a new one." }, 401);

  const buckets = loginBuckets("admincode", clientIp(c.req), email);
  const gate = await checkThrottle(db, buckets);
  if (!gate.ok) return c.json({ error: lockedMessage(gate.retryAfter) }, 429, { "retry-after": String(gate.retryAfter) });
  if (!EMAIL_RE.test(email) || code.length !== 6) { await recordFailure(db, buckets); return wrong(); }

  const row = await db
    .prepare("SELECT * FROM admin_login_codes WHERE email=? AND used_at IS NULL AND expires_at > datetime('now') ORDER BY id DESC LIMIT 1")
    .bind(email).first();
  if (!row || row.attempts >= MAX_GUESSES) { await recordFailure(db, buckets); return wrong(); }

  if (!sameString(await codeHash(env.ADMIN_TOKEN_SECRET, email, code), row.code_hash)) {
    // The fifth wrong guess spends the code outright.
    await db.prepare("UPDATE admin_login_codes SET attempts=attempts+1, used_at=CASE WHEN attempts+1>=? THEN datetime('now') ELSE used_at END WHERE id=?")
      .bind(MAX_GUESSES, row.id).run();
    await recordFailure(db, buckets);
    return wrong();
  }

  // Authorisation is read again now, not when the code was sent: an account
  // switched off in the last ten minutes doesn't get in on an old code.
  const who = await whoIs(env, email);
  if (!who) { await recordFailure(db, buckets); return wrong(); }

  if (!who.owner && who.user.totp_enabled) {
    const totp = String(body.totp || "");
    // The code is right, so it isn't spent yet — the 2FA step follows.
    if (!totp) return c.json({ error: "2FA required.", needTotp: true }, 401);
    if (!(await totpVerify(who.user.totp_secret, totp))) {
      await recordFailure(db, buckets);
      return c.json({ error: "Wrong 2FA code.", needTotp: true }, 401);
    }
  }

  // Spend it — conditionally, so two tabs racing the same code get one session.
  const spent = await db.prepare("UPDATE admin_login_codes SET used_at=datetime('now') WHERE id=? AND used_at IS NULL").bind(row.id).run();
  if (!spent.meta.changes) return wrong();
  await clearFailures(db, buckets);

  if (who.owner) {
    const token = await issueToken(env.ADMIN_TOKEN_SECRET, { typ: "admin", uid: 0, role: "super", scope: null, master: true, email, via: "code" });
    return c.json({ token, role: "Super admin", name: email, scope: null, master: true });
  }
  const u = who.user;
  await db.prepare("UPDATE admin_users SET last_login=datetime('now') WHERE id=?").bind(u.id).run();
  const token = await issueToken(env.ADMIN_TOKEN_SECRET, { typ: "admin", uid: u.id, role: u.role, scope: u.scope || null, via: "code" });
  const role = u.role === "super" ? "Super admin" : `${(u.scope || "").charAt(0).toUpperCase() + (u.scope || "").slice(1)} manager`;
  return c.json({ token, role, name: u.name, scope: u.scope || null, mustChange: false, totpEnabled: !!u.totp_enabled });
}
