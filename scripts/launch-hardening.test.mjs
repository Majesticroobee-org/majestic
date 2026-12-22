// The fixes from the pre-launch security review, each proven against the real
// schema and the real routes. Every check is named for what it stops.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { shop } from "../worker/shop.js";
import { admin } from "../worker/admin.js";
import { account } from "../worker/customers.js";
import { releaseExpiredOrders } from "../worker/payments.js";
import { issueToken } from "../worker/util.js";
import { ruleFor, rateLimit } from "../worker/abuse.js";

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
      _stmt() { return [sql, args]; },
    };
  },
  // D1 runs a batch as one transaction: any failure rolls back all of it.
  async batch(list) {
    sqlite.exec("BEGIN");
    try { for (const s of list) { const [sql, args] = s._stmt(); sqlite.prepare(sql).run(...args); } sqlite.exec("COMMIT"); }
    catch (e) { sqlite.exec("ROLLBACK"); throw e; }
    return [];
  },
};
const outbox = [];
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.resend.com/")) { outbox.push(JSON.parse(init.body)); return new Response("{}", { headers: { "content-type": "application/json" } }); }
  throw new Error("unexpected fetch " + url);
};
const env = { DB, ADMIN_TOKEN_SECRET: "test-secret", RESEND_API_KEY: "re_test" };
const ctxStub = { waitUntil() {}, passThroughOnException() {} };
const app = new Hono().route("/api", shop).route("/api/admin", admin).route("/api/account", account);
const call = async (path, { method = "GET", body, token } = {}) => {
  const r = await app.request(`http://x/api${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }, env, ctxStub);
  return { status: r.status, body: await r.json().catch(() => null) };
};
const row = (sql, ...a) => sqlite.prepare(sql).get(...a);
const run = (sql, ...a) => sqlite.prepare(sql).run(...a);

const superT = await issueToken("test-secret", { typ: "admin", uid: 0, role: "super", scope: null });
run("INSERT INTO admin_users (id, username, name, role, scope, pass_hash, pass_salt, must_change) VALUES (51, 'lagosmgr', 'Lagos Manager', 'manager', 'lagos', 'x', 'x', 0)");
const lagosT = await issueToken("test-secret", { typ: "admin", uid: 51, role: "manager", scope: "lagos" });

const site = JSON.parse(row("SELECT value FROM settings WHERE key='site'").value);
run("UPDATE settings SET value=? WHERE key='site'", JSON.stringify({ ...site, dailyDealOn: false, signupPerkOn: false, bankDetails: "Test Bank, 0000000000" }));
const v = row("SELECT v.id, v.product_id FROM variants v JOIN products p ON p.id=v.product_id WHERE p.live=1 AND v.active=1 ORDER BY v.id LIMIT 1");
run("UPDATE variants SET price_ngn=10000 WHERE id=?", v.id);
run("UPDATE stock SET qty = CASE WHEN location_id='lagos' THEN 1 ELSE 0 END WHERE variant_id=?", v.id);
const stockOf = () => row("SELECT qty FROM stock WHERE variant_id=? AND location_id='lagos'", v.id).qty;
let n = 0;
const order = (over = {}) => call("/orders", { method: "POST", body: {
  customer: { name: "Ada Okafor", phone: `0803100${String(++n).padStart(4, "0")}`, email: over.email || `buyer${n}@example.com`, address: "1 Palm Close" },
  city: "lagos", fulfill: "collect", pay: "transfer", items: [{ productId: v.product_id, variantId: v.id, qty: 1 }], acceptSplit: true, ...over,
} });

console.log("\nThe last bottle");
const startCounter = row("SELECT v FROM counters WHERE k='order_no'").v;
const first = await order({ email: "ada@example.com" });
check("the first buyer gets it", first.status, 200);
const second = await order();
check("a second buyer after it's gone is refused at the stock check", second.status, 400);
check("…and the shelf reads zero, not minus one", stockOf(), 0);
run("UPDATE stock SET qty = 2 WHERE variant_id=? AND location_id='lagos'", v.id);
const dup = await order({ items: [{ productId: v.product_id, variantId: v.id, qty: 2 }, { productId: v.product_id, variantId: v.id, qty: 2 }] });
// Each line passes the stock check on its own; together they take more than
// the shelf holds — the same shape as two shoppers racing for the last ones.
// The database refuses the take and the whole order rolls back.
check("the same item twice in one cart is caught by the database, whole order rolled back", [dup.status, dup.body.soldOut, stockOf()], [409, true, 2]);
check("…and leaves no half-written order behind", row("SELECT COUNT(*) AS n FROM order_items WHERE qty=2 AND variant_id=?", v.id).n, 0);
let raised = "";
try { run("UPDATE stock SET qty = qty - 5 WHERE variant_id=? AND location_id='lagos'", v.id); } catch (e) { raised = e.message; }
check("taking stock below zero is refused outright", /out_of_stock/.test(raised), true);
run("UPDATE stock SET qty = qty + 1 WHERE variant_id=? AND location_id='lagos'", v.id);
check("…while putting stock back is never refused", stockOf(), 3);
run("UPDATE stock SET qty = 2 WHERE variant_id=? AND location_id='lagos'", v.id);
run("UPDATE stock SET qty = 0 WHERE variant_id=? AND location_id='lagos'", v.id);

console.log("\nOrder numbers");
check("they come from the counter", first.body.order.no, `MR-${startCounter + 1}`);
const before = row("SELECT v FROM counters WHERE k='order_no'").v;
run("INSERT INTO orders (no, customer, phone, city, fulfilled_from, method, pay, status, subtotal, total) VALUES (?, 'x', '0', 'lagos', 'lagos', 'Delivery', 'Bank transfer', 'Processing', 0, 0)", `MR-${before + 1}`);
run("UPDATE stock SET qty = 5 WHERE variant_id=? AND location_id='lagos'", v.id);
const next = await order();
check("a number already taken (imported, hand-entered) is stepped over", next.body.order.no, `MR-${before + 2}`);
check("the counter starts after the shop's existing orders", startCounter >= 10000, true);

console.log("\nUnpaid holds");
const no = first.body.order.no;
check("a transfer order holds its stock for 48 hours, not forever", !!row("SELECT pay_expires_at FROM orders WHERE no=?", no).pay_expires_at, true);
run("UPDATE orders SET pay_expires_at=datetime('now','-1 minute') WHERE no=?", next.body.order.no);
await call(`/admin/orders/${next.body.order.no}`, { method: "PATCH", body: { status: "Packed" }, token: superT });
run("UPDATE orders SET pay_expires_at=datetime('now','-1 minute') WHERE no=?", no);
const stockBeforeSweep = stockOf();
const swept = await releaseExpiredOrders(env);
check("an untouched, unconfirmed transfer is released after its hold", [swept.expired, row("SELECT status FROM orders WHERE no=?", no).status], [1, "Cancelled"]);
check("…its bottle goes back on the shelf", stockOf(), stockBeforeSweep + 1);
check("an order staff have moved on is never swept", row("SELECT status FROM orders WHERE no=?", next.body.order.no).status, "Packed");

console.log("\nCancelling in the admin");
run("UPDATE stock SET qty = 3 WHERE variant_id=? AND location_id='lagos'", v.id);
const o3 = (await order()).body.order.no;
check("ordering takes one", stockOf(), 2);
await call(`/admin/orders/${o3}`, { method: "PATCH", body: { status: "Cancelled" }, token: superT });
check("cancelling puts it back", stockOf(), 3);
await call(`/admin/orders/${o3}`, { method: "PATCH", body: { status: "Cancelled" }, token: superT });
check("cancelling twice doesn't put it back twice", stockOf(), 3);
await call(`/admin/orders/${o3}`, { method: "PATCH", body: { status: "Processing" }, token: superT });
check("bringing it back takes it again", stockOf(), 2);

console.log("\nWhat a store manager can reach");
run("INSERT INTO orders (no, customer, phone, city, fulfilled_from, method, pay, status, subtotal, total) VALUES ('MR-90001', 'x', '0', 'abuja', 'abuja', 'Delivery', 'Bank transfer', 'Processing', 0, 0)");
check("not another store's orders", (await call("/admin/orders/MR-90001", { method: "PATCH", body: { status: "Cancelled" }, token: lagosT })).status, 403);
check("…but their own", (await call(`/admin/orders/${o3}`, { method: "PATCH", body: { status: "Packed" }, token: lagosT })).status, 200);
check("not another store's stock", (await call("/admin/stock", { method: "PATCH", body: { variantId: v.id, location: "abuja", delta: 5 }, token: lagosT })).status, 403);
await call("/admin/settings", { method: "PUT", body: { settings: { bankDetails: "MANAGER'S OWN ACCOUNT", erpBaseUrl: "https://evil.example", siteUrl: "https://phish.example", heroHeadline: "Summer scents" } }, token: lagosT });
const after = JSON.parse(row("SELECT value FROM settings WHERE key='site'").value);
check("not the bank details, the ERP address or the site address", [after.bankDetails === "MANAGER'S OWN ACCOUNT", after.erpBaseUrl === "https://evil.example", after.siteUrl === "https://phish.example"], [false, false, false]);
check("…but the shop's words, yes", after.heroHeadline, "Summer scents");
check("not the email log (reset links)", (await call("/admin/automation-runs", { token: lagosT })).status, 403);
check("a promo can't be more than 100% off", (await call("/admin/promos", { method: "POST", body: { code: "FREEMONEY", kind: "pct", value: 150 }, token: superT })).status, 400);

console.log("\nOrder tracking");
check("a number alone tells you nothing", (await call(`/orders/track?no=${o3}`)).status, 404);
check("…nor a number with the wrong contact (same answer as no such order)", (await call(`/orders/track?no=${o3}&contact=someone@else.com`)).status, 404);
check("the number and the phone used, yes", (await call(`/orders/track?no=${no}&contact=08031000001`)).status, 200);

console.log("\nSigning up as someone else");
const reg = await call("/account/register", { method: "POST", body: { email: "ada@example.com", password: "attacker-pass", name: "Not Ada" } });
check("anyone can still open an account", reg.status, 200);
let me = await call("/account/me", { token: reg.body.token });
check("but Ada's orders aren't shown until the email is confirmed", me.body.orders.length, 0);
check("…and neither are her reward codes", me.body.rewards.length, 0);
const link = outbox.map((m) => /verify=([0-9a-f]{64})/.exec(m.text || "")).find(Boolean);
check("a confirmation link went to that address", !!link, true);
const ver = await call("/account/verify", { method: "POST", body: { token: link && link[1] } });
check("following it confirms the address", [ver.status, ver.body.customer.emailVerified], [200, true]);
me = await call("/account/me", { token: ver.body.token });
check("…and only then do the orders appear", me.body.orders.length >= 1, true);
check("a link works once", (await call("/account/verify", { method: "POST", body: { token: link && link[1] } })).status, 400);

console.log("\nPassword reset links");
outbox.length = 0;
await call("/account/password/forgot", { method: "POST", body: { email: "ada@example.com" } });
const logged = row("SELECT body FROM automation_runs WHERE automation_id='password_reset' ORDER BY rowid DESC LIMIT 1");
check("once sent, the working link isn't kept in the log", /reset=/.test(logged.body), false);

console.log("\nThe public catalogue");
const store = await call("/store");
check("doesn't publish the ERP link's settings", Object.keys(store.body.settings).filter((k) => /^erp/i.test(k)), []);

console.log("\nRate limits");
check("placing an order is limited", ruleFor("POST", "/api/orders").binding, "RL_CHECKOUT");
check("so is paying again", ruleFor("POST", "/api/orders/MR-1/pay").binding, "RL_CHECKOUT");
check("tracking and the payment check are limited", [ruleFor("GET", "/api/orders/track").binding, ruleFor("GET", "/api/squad/verify").binding], ["RL_LOOKUP", "RL_LOOKUP"]);
check("the sign-up and contact forms are limited", [ruleFor("POST", "/api/leads").binding, ruleFor("POST", "/api/account/register").binding, ruleFor("POST", "/api/inquiries/4/messages").binding], ["RL_FORMS", "RL_FORMS", "RL_FORMS"]);
check("browsing never is", [ruleFor("GET", "/api/store"), ruleFor("POST", "/api/track")], [null, null]);
const limited = new Hono().use("/api/*", rateLimit).post("/api/orders", (c) => c.json({ ok: true }));
let allow = 2;
const lenv = { RL_CHECKOUT: { limit: async () => ({ success: allow-- > 0 }) } };
const hits = [];
for (let i = 0; i < 3; i++) hits.push((await limited.request("http://x/api/orders", { method: "POST" }, lenv)).status);
check("past the limit, a clear 429", hits, [200, 200, 429]);

console.log("\nThe sign-up gift's minimum spend");
{
  const cur = JSON.parse(row("SELECT value FROM settings WHERE key='site'").value);
  run("UPDATE settings SET value=? WHERE key='site'", JSON.stringify({ ...cur, signupPerkOn: true }));
  await call("/admin/settings", { method: "PUT", body: { settings: { signupPerkMinSpend: 25000 } }, token: superT });
  check("an owner sets it", JSON.parse(row("SELECT value FROM settings WHERE key='site'").value).signupPerkMinSpend, 25000);
  await call("/admin/settings", { method: "PUT", body: { settings: { signupPerkMinSpend: 0 } }, token: lagosT });
  check("a store manager can't", JSON.parse(row("SELECT value FROM settings WHERE key='site'").value).signupPerkMinSpend, 25000);
  check("shoppers can read it, to be told", (await call("/store")).body.settings.signupPerkMinSpend, 25000);
  await call("/leads", { method: "POST", body: { source: "popup", name: "Gift Seeker", email: "gift@example.com", phone: "08059990001", marketingOptIn: false } });
  run("UPDATE stock SET qty = 10 WHERE variant_id=? AND location_id='lagos'", v.id);
  const small = await order({ email: "gift@example.com", items: [{ productId: v.product_id, variantId: v.id, qty: 1 }] });
  check("a ₦10,000 order doesn't carry the gift", [small.status, small.body.order.gift || ""], [200, ""]);
  check("…and the gift isn't used up", row("SELECT perk_order_no FROM leads WHERE email='gift@example.com'").perk_order_no, null);
  const big = await order({ email: "gift@example.com", items: [{ productId: v.product_id, variantId: v.id, qty: 3 }] });
  check("a ₦30,000 order does", /Sign-up gift/.test(big.body.order.gift || ""), true);
  const src = readFileSync("src/storefront/signup-offer.jsx", "utf8") + readFileSync("src/storefront/account.jsx", "utf8");
  check("the pop-up and the account page say what the minimum is", (src.match(/signupPerkMinSpend/g) || []).length >= 2, true);
}

console.log("\nCheckout wording matches the hold");
{
  const src = readFileSync("src/storefront/pages.jsx", "utf8") + readFileSync("src/storefront/mobile-pages.jsx", "utf8");
  check("transfers say 48 hours, as the sweep does", [/2 hours/.test(src), (src.match(/48 hours/g) || []).length], [false, 3]);
}

console.log(failures ? `\n${failures} hardening check(s) failed.` : "\nAll launch-hardening checks pass.");
process.exit(failures ? 1 : 0);
