// Staff sign-in by emailed code, against the real schema and the real routes.
//
// The code replaces a password, so it has to be at least as hard to get past:
//
//   · an authorised address gets a code; any other address gets the same
//     answer and no email, so the form can't list who works here
//   · the code signs in once, for ten minutes, and dies after five wrong guesses
//   · owners (STAFF_EMAILS) sign in as super admin; a staff account signs in as
//     itself, keeps its store, and still needs its 2FA code
//   · a switched-off account can't use a code, or a session it already had
//   · with no email service connected, the option isn't offered at all
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { admin } from "../worker/admin.js";
import { newCode, ownerEmails, codeHash } from "../worker/staff-login.js";
import { hashPassword } from "../worker/util.js";
import { createHmac } from "node:crypto";
import { Hono } from "hono";

// RFC 6238, independently of the code under test.
function totpCode(secretB32) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secretB32) bits += A.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8);
  ctr.writeUInt32BE(Math.floor(Date.now() / 30000), 4);
  const mac = createHmac("sha1", key).update(ctr).digest();
  const o = mac[mac.length - 1] & 15;
  return String(((mac.readUInt32BE(o) & 0x7fffffff) % 1000000)).padStart(6, "0");
}

let failures = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`);
};

const sqlite = new DatabaseSync(":memory:");
for (const f of readdirSync("migrations").filter((x) => x.endsWith(".sql")).sort()) sqlite.exec(readFileSync(`migrations/${f}`, "utf8"));
const DB = {
  prepare(sql) {
    let args = [];
    const st = () => sqlite.prepare(sql);
    return {
      bind(...a) { args = a; return this; },
      async all() { return { results: st().all(...args) }; },
      async first() { return st().get(...args) ?? null; },
      async run() { const r = st().run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }; },
    };
  },
  async batch(list) { for (const s of list) await s.run(); return []; },
};
const row = (sql, ...a) => sqlite.prepare(sql).get(...a);

// Resend, intercepted: every email "sent" lands here instead.
const outbox = [];
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.resend.com/")) {
    outbox.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: "em_" + outbox.length }), { headers: { "content-type": "application/json" } });
  }
  throw new Error("unexpected fetch " + url);
};
const codeIn = (mail) => (/\b(\d{6})\b/.exec(mail.subject) || [])[1];

const baseEnv = { DB, ADMIN_TOKEN_SECRET: "test-secret", RESEND_API_KEY: "re_test", STAFF_EMAILS: "Owner@Shop.example, second@shop.example" };
const ctxStub = { waitUntil() {}, passThroughOnException() {} };
let ipSeq = 0;
// Mounted exactly as worker/index.js mounts it. Each call comes from a fresh
// IP unless one is given, so the per-IP throttle only bites where a test means
// it to.
const app = new Hono().route("/api/admin", admin);
const req = (path, opts = {}) => app.request(`http://x/api/admin${path}`, {
  method: opts.method || "GET",
  headers: {
    ...(opts.body ? { "content-type": "application/json" } : {}),
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    "cf-connecting-ip": opts.ip || `10.0.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`,
  },
  body: opts.body ? JSON.stringify(opts.body) : undefined,
}, opts.env || baseEnv, ctxStub);
const json = async (r) => ({ status: r.status, ...(await r.json()) });

console.log("\nThe small rules");
check("codes are six digits", /^\d{6}$/.test(newCode()), true);
check("…and not the same twice in a row (almost surely)", newCode() !== newCode() || newCode() !== newCode(), true);
check("owner addresses are read case-blind from STAFF_EMAILS", ownerEmails(baseEnv), ["owner@shop.example", "second@shop.example"]);
check("junk in STAFF_EMAILS is ignored", ownerEmails({ STAFF_EMAILS: "nope, ok@x.co;;" }), ["ok@x.co"]);

console.log("\nWhether it is offered");
check("offered when email is connected", (await json(await req("/login/options"))).emailCode, true);
check("not offered with no email service", (await json(await req("/login/options", { env: { ...baseEnv, RESEND_API_KEY: "" } }))).emailCode, false);
check("asking for a code with no email service says so plainly",
  (await req("/login/code", { method: "POST", body: { email: "owner@shop.example" }, env: { ...baseEnv, RESEND_API_KEY: "" } })).status, 503);

console.log("\nAn owner signs in");
let r = await json(await req("/login/code", { method: "POST", body: { email: " OWNER@shop.example " } }));
check("the request is accepted", [r.status, r.ok], [200, true]);
check("one email went out, to the owner", [outbox.length, outbox[0] && outbox[0].to[0]], [1, "owner@shop.example"]);
const ownerCode = codeIn(outbox[0]);
check("the code is in the subject, for the phone's lock screen", /^\d{6}$/.test(ownerCode || ""), true);
check("only a hash of it is stored", row("SELECT COUNT(*) AS n FROM admin_login_codes WHERE code_hash=?", ownerCode).n, 0);
check("the send is recorded as delivered", row("SELECT delivery FROM admin_login_codes ORDER BY id DESC LIMIT 1").delivery, "sent");

const wrongCode = ownerCode === "000000" ? "111111" : "000000";
r = await json(await req("/login/code/verify", { method: "POST", body: { email: "owner@shop.example", code: wrongCode } }));
check("a wrong code is refused", r.status, 401);
r = await json(await req("/login/code/verify", { method: "POST", body: { email: "owner@shop.example", code: ownerCode } }));
check("the right code signs in as super admin", [r.status, r.role, !!r.token], [200, "Super admin", true]);
const ownerToken = r.token;
r = await json(await req("/me", { token: ownerToken }));
check("…and the session knows who it is", [r.master, r.email], [true, "owner@shop.example"]);
r = await json(await req("/login/code/verify", { method: "POST", body: { email: "owner@shop.example", code: ownerCode } }));
check("the same code can't be used twice", r.status, 401);

console.log("\nSomeone who isn't staff");
const before = outbox.length;
r = await json(await req("/login/code", { method: "POST", body: { email: "stranger@example.com" } }));
check("gets exactly the same answer as staff", [r.status, r.message], [200, (await json(await req("/login/code", { method: "POST", body: { email: "second@shop.example" } }))).message]);
check("…and no email (only the real staffer's went out)", outbox.length - before, 1);
r = await json(await req("/login/code/verify", { method: "POST", body: { email: "stranger@example.com", code: "123456" } }));
check("and can't sign in with any code", r.status, 401);

console.log("\nGuessing");
outbox.length = 0;
await req("/login/code", { method: "POST", body: { email: "second@shop.example" } });
const realCode = codeIn(outbox[0]);
const bad = ["000000", "111111", "222222", "333333", "444444", "555555"].filter((c) => c !== realCode).slice(0, 5);
for (const c of bad) await req("/login/code/verify", { method: "POST", body: { email: "second@shop.example", code: c } });
r = await json(await req("/login/code/verify", { method: "POST", body: { email: "second@shop.example", code: realCode } }));
check("after five wrong guesses even the right code is dead", r.status, 401);

console.log("\nCodes expire");
outbox.length = 0;
await req("/login/code", { method: "POST", body: { email: "owner@shop.example" } });
const stale = codeIn(outbox[0]);
sqlite.prepare("UPDATE admin_login_codes SET expires_at=datetime('now','-1 minute') WHERE used_at IS NULL").run();
r = await json(await req("/login/code/verify", { method: "POST", body: { email: "owner@shop.example", code: stale } }));
check("a code past its ten minutes is refused", r.status, 401);

console.log("\nAsking again");
outbox.length = 0;
await req("/login/code", { method: "POST", body: { email: "owner@shop.example" } });
await req("/login/code", { method: "POST", body: { email: "owner@shop.example" } });
const [first, second] = outbox.map(codeIn);
if (first !== second) {
  r = await json(await req("/login/code/verify", { method: "POST", body: { email: "owner@shop.example", code: first } }));
  check("a newer code retires the older one", r.status, 401);
}
r = await json(await req("/login/code/verify", { method: "POST", body: { email: "owner@shop.example", code: second } }));
check("…and the newest works", r.status, 200);

console.log("\nFlooding an inbox");
outbox.length = 0;
for (let i = 0; i < 9; i++) await req("/login/code", { method: "POST", body: { email: "second@shop.example" } });
check("an address gets at most five codes per quarter hour, however many IPs ask", outbox.length <= 5, true);
const fromOneIp = [];
for (let i = 0; i < 35; i++) fromOneIp.push((await req("/login/code", { method: "POST", body: { email: `x${i}@nowhere.example` }, ip: "9.9.9.9" })).status);
check("one IP asking for many addresses is slowed down", fromOneIp.includes(429), true);

console.log("\nA staff account");
const { salt, hash } = await hashPassword("irrelevant-pass");
sqlite.prepare("INSERT INTO admin_users (username, name, email, role, scope, pass_hash, pass_salt, must_change) VALUES ('amaka','Amaka Okoro','amaka@shop.example','manager','lagos',?,?,1)").run(hash, salt);
const amaka = row("SELECT id FROM admin_users WHERE username='amaka'").id;
outbox.length = 0;
await req("/login/code", { method: "POST", body: { email: "amaka@shop.example" } });
check("gets a code addressed to them by name", /Hi Amaka,/.test(outbox[0] && outbox[0].text), true);
r = await json(await req("/login/code/verify", { method: "POST", body: { email: "amaka@shop.example", code: codeIn(outbox[0]) } }));
check("signs in as themselves, in their store", [r.status, r.role, r.scope, r.name], [200, "Lagos manager", "lagos", "Amaka Okoro"]);
const amakaToken = r.token;
r = await json(await req("/me", { token: amakaToken }));
check("isn't asked to change a password they never needed", r.mustChange, false);
r = await json(await req("/users", { token: amakaToken }));
check("a manager still can't manage staff", r.status, 403);

console.log("\nSwitching someone off");
r = await json(await req(`/users/${amaka}`, { method: "PATCH", body: { active: false }, token: ownerToken }));
check("an owner can switch an account off", r.ok, true);
r = await json(await req("/me", { token: amakaToken }));
check("the session they already had stops working at once", r.status, 401);
outbox.length = 0;
await req("/login/code", { method: "POST", body: { email: "amaka@shop.example" } });
check("and no code is sent to them any more", outbox.length, 0);
sqlite.prepare("UPDATE admin_users SET active=1 WHERE id=?").run(amaka);

console.log("\n2FA still applies");
const secret = "JBSWY3DPEHPK3PXP";
sqlite.prepare("UPDATE admin_users SET totp_secret=?, totp_enabled=1 WHERE id=?").run(secret, amaka);
outbox.length = 0;
await req("/login/code", { method: "POST", body: { email: "amaka@shop.example" } });
const c2 = codeIn(outbox[0]);
r = await json(await req("/login/code/verify", { method: "POST", body: { email: "amaka@shop.example", code: c2 } }));
check("the emailed code alone isn't enough with 2FA on", [r.status, r.needTotp], [401, true]);
r = await json(await req("/login/code/verify", { method: "POST", body: { email: "amaka@shop.example", code: c2, totp: totpCode(secret) } }));
check("…the code plus the 2FA code is", r.status, 200);

console.log("\nManaging emails in Team");
r = await json(await req(`/users/${amaka}`, { method: "PATCH", body: { email: "owner@shop.example" }, token: ownerToken }));
check("an email can be set on an account", r.ok, true);
r = await json(await req("/users", { method: "POST", body: { username: "bisi", name: "Bisi", role: "manager", scope: "lagos", email: "owner@shop.example" }, token: ownerToken }));
check("two accounts can't share one email", r.status, 400);
r = await json(await req("/users", { method: "POST", body: { username: "bad name!", name: "X", role: "super" }, token: ownerToken }));
check("usernames are kept to plain characters", r.status, 400);
check("the hash is keyed — the same code for another address hashes differently",
  (await codeHash("k", "a@x.co", "123456")) !== (await codeHash("k", "b@x.co", "123456")), true);

console.log("\nThe privacy page names the new provider");
check("Squad, not Paystack", /Squad/.test(row("SELECT body FROM content_pages WHERE slug='privacy'").body) && !/Paystack/.test(row("SELECT body FROM content_pages WHERE slug='privacy'").body), true);

console.log(failures ? `\n${failures} staff sign-in check(s) failed.` : "\nAll staff sign-in checks pass.");
process.exit(failures ? 1 : 0);
