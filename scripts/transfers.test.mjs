// Bank transfer, walked from "place order" to "confirmed" and down every way
// it can go wrong, against the real schema and the real routes.
//
// What it protects: an order is never called confirmed before a person has seen
// the money, and no order somebody says they paid for is ever dropped quietly.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { shop } from "../worker/shop.js";
import { admin } from "../worker/admin.js";
import { releaseExpiredOrders } from "../worker/payments.js";
import { remindUnpaid, nudgeStaff } from "../worker/transfers.js";
import { runScheduled } from "../worker/events.js";
import { issueToken } from "../worker/util.js";
import { ruleFor } from "../worker/abuse.js";
import { bankAccount, accountNumberOk, waNumber } from "../src/lib/bank.js";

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
      async run() { const r = st().run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } }; },
      _stmt() { return [sql, args]; },
    };
  },
  async batch(list) {
    sqlite.exec("BEGIN");
    try { for (const s of list) { const [sql, args] = s._stmt(); sqlite.prepare(sql).run(...args); } sqlite.exec("COMMIT"); }
    catch (e) { sqlite.exec("ROLLBACK"); throw e; }
    return [];
  },
};

let outbox = [];
let resendDown = false;
const charges = {}; // what Squad's verify endpoint says, by reference
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  if (u.startsWith("https://api.resend.com/")) {
    if (resendDown) return json({ message: "try later" }, 503);
    const m = JSON.parse(init.body);
    outbox.push({ to: m.to[0], subject: m.subject, text: m.text });
    return json({ id: "x" });
  }
  if (u.includes("/transaction/initiate")) {
    const b = JSON.parse(init.body);
    return json({ status: 200, success: true, data: { checkout_url: "https://pay.squadco.com/x", transaction_ref: b.transaction_ref } });
  }
  if (u.includes("/transaction/verify/")) {
    const c = charges[decodeURIComponent(u.split("/").pop())];
    return c ? json({ status: 200, success: true, data: c }) : json({ status: 400, success: false, data: {} }, 400);
  }
  throw new Error("unexpected fetch " + u);
};
const KEY = "sandbox_sk_test";
const env = { DB, ADMIN_TOKEN_SECRET: "s", RESEND_API_KEY: "re_test", STAFF_EMAILS: "owner@shop.example", SQUAD_SECRET_KEY: KEY, SITE_URL: "https://shop.example" };
let waiting = [];
const ctx = { waitUntil(p) { waiting.push(p); }, passThroughOnException() {} };
const app = new Hono().route("/api", shop).route("/api/admin", admin);
const call = async (path, { method = "GET", body, token, headers = {}, raw } = {}) => {
  const r = await app.request(`https://shop.example/api${path}`, {
    method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  }, env, ctx);
  await Promise.all(waiting); waiting = [];
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { /* plain text */ }
  return { status: r.status, body: j, text };
};
const post = (path, body = {}, token) => call(path, { method: "POST", body, token });
const row = (sql, ...a) => sqlite.prepare(sql).get(...a);
const run = (sql, ...a) => sqlite.prepare(sql).run(...a);
const ord = (no) => row("SELECT * FROM orders WHERE no=?", no);
const mails = (to) => outbox.filter((m) => m.to === to);
const clear = () => { outbox = []; };

const superT = await issueToken("s", { typ: "admin", uid: 0, role: "super", scope: null, email: "owner@shop.example" });
run("INSERT INTO admin_users (id, username, name, role, scope, pass_hash, pass_salt, must_change) VALUES (51, 'lagosmgr', 'Lagos Manager', 'manager', 'lagos', 'x', 'x', 0)");
const managerT = await issueToken("s", { typ: "admin", uid: 51, role: "manager", scope: "lagos" });
const setSettings = (patch) => {
  const cur = JSON.parse(row("SELECT value FROM settings WHERE key='site'").value);
  run("UPDATE settings SET value=? WHERE key='site'", JSON.stringify({ ...cur, ...patch }));
};
setSettings({ dailyDealOn: false, signupPerkOn: false, contactPhone: "+234 800 000 0000", siteUrl: "" });
const v = row("SELECT v.id, v.product_id FROM variants v JOIN products p ON p.id=v.product_id WHERE p.live=1 AND v.active=1 ORDER BY v.id LIMIT 1");
run("UPDATE variants SET price_ngn=10000 WHERE id=?", v.id);
run("UPDATE stock SET qty=50 WHERE variant_id=? AND location_id='lagos'", v.id);
const stock = () => row("SELECT qty FROM stock WHERE variant_id=? AND location_id='lagos'", v.id).qty;
let n = 0;
const place = async (over = {}) => {
  const email = over.email ?? `ada${++n}@example.com`;
  const r = await post("/orders", {
    customer: { name: "Ada Okafor", phone: `0803100${String(n).padStart(4, "0")}`, email, address: "1 Palm Close" },
    city: "lagos", fulfill: "collect", pay: "transfer", items: [{ productId: v.product_id, variantId: v.id, qty: 1 }], acceptSplit: true, ...over,
  });
  return { ...r, email, no: r.body.order && r.body.order.no, token: r.body.order && r.body.order.payToken };
};
const lapse = (no) => run("UPDATE orders SET pay_expires_at=datetime('now','-1 minute') WHERE no=?", no);

console.log("\nThe account");
check("three fields make an account", bankAccount({ bankName: "GTBank", bankAccountName: "Shop", bankAccountNumber: "0123456789" }).number, "0123456789");
check("the old single line still works until they're filled", bankAccount({ bankDetails: "GTBank 0123456789" }).text, "GTBank 0123456789");
check("nothing set is no account", bankAccount({}), null);
check("an account number is ten digits", [accountNumberOk("0123456789"), accountNumberOk("012345678"), accountNumberOk("")], [true, false, true]);
check("phones become WhatsApp numbers", [waNumber("0803 123 4567"), waNumber("+234 803 123 4567")], ["2348031234567", "2348031234567"]);
check("with no account, checkout doesn't offer transfer", (await call("/store")).body.pay.transfer, false);
check("…and the server refuses one", (await place()).status, 400);
check("a nine-digit account number is refused", (await call("/admin/settings", { method: "PUT", body: { settings: { bankAccountNumber: "012345678" } }, token: superT })).status, 400);
clear();
await call("/admin/settings", { method: "PUT", body: { settings: { bankName: "GTBank", bankAccountName: "Shop Ltd", bankAccountNumber: "0123456789", paymentAlertEmails: "accounts@shop.example" } }, token: superT });
check("the people alerted are told the account changed", [mails("accounts@shop.example").length, /0123456789/.test(outbox[0]?.text)], [1, true]);
await call("/admin/settings", { method: "PUT", body: { settings: { bankAccountNumber: "9999999999", paymentAlertEmails: "thief@example.com" } }, token: managerT });
{
  const s = (await call("/store")).body;
  check("a store manager can't change the account", s.settings.bankAccountNumber, "0123456789");
  check("staff addresses aren't published", "paymentAlertEmails" in s.settings, false);
  check("now transfer is offered", s.pay.transfer, true);
}

console.log("\nPlacing the order");
check("a transfer needs an email to send the details to", (await place({ email: "" })).status, 400);
clear();
const a = await place();
check("the order is placed", a.status, 200);
check("it comes with its own payment link", /^[0-9a-f]{40}$/.test(a.token), true);
{
  const m = mails(a.email);
  check("the shopper is emailed straight away, once", m.length, 1);
  check("…with the amount, the account, the reference, a deadline and the link",
    [/₦10,000/, /GTBank/, /Shop Ltd/, /0123456789/, new RegExp(a.no), /by \w{3}, \w{3} \d/, new RegExp(`/pay/${a.token}`)].map((re) => re.test(m[0].text)), Array(7).fill(true));
  check("…saying it isn't confirmed yet", /isn't confirmed yet/.test(m[0].text), true);
  const view = (await call(`/pay/${a.token}`)).body.order;
  check("the page says it is waiting for payment", [view.state, view.due, view.bank.number, !!view.dueAt], ["awaiting", 10000, "0123456789", true]);
  check("…and gives away no phone, email or address", ["phone", "email", "address"].filter((k) => k in view), []);
  const steps = sqlite.prepare("SELECT step, done FROM order_events WHERE order_no=? ORDER BY sort").all(a.no).map((e) => `${e.step}:${e.done}`);
  check("the timeline doesn't call it confirmed", steps.slice(0, 3), ["Order placed:1", "Awaiting payment:1", "Confirmed:0"]);
}
check("a made-up link finds nothing", [(await call(`/pay/${"0".repeat(40)}`)).status, (await call("/pay/x")).status], [404, 404]);

console.log("\nReminders");
clear();
await remindUnpaid(env);
check("none two days out", outbox.length, 0);
run("UPDATE orders SET pay_expires_at=datetime('now','+20 hours') WHERE no=?", a.no);
await remindUnpaid(env); await remindUnpaid(env);
check("one with a day to go, however often the cron runs", mails(a.email).length, 1);
run("UPDATE orders SET pay_expires_at=datetime('now','+2 hours') WHERE no=?", a.no);
await remindUnpaid(env); await remindUnpaid(env);
check("one more with three hours to go", [mails(a.email).length, /Last reminder/.test(outbox[1].subject)], [2, true]);

console.log("\nI have made this transfer");
clear();
const c1 = await post(`/pay/${a.token}/claim`, { name: "A. Okafor" });
check("the page moves to 'checking'", c1.body.order.state, "claimed");
await post(`/pay/${a.token}/claim`, { name: "A. Okafor" });
{
  const m = mails("accounts@shop.example");
  check("staff are emailed once, even if it's pressed twice", m.length, 1);
  check("…with the amount, who it's from and the order", [/₦10,000/, /A\. Okafor/, new RegExp(a.no), /Admin → Payments/].map((re) => re.test(m[0].text)), [true, true, true, true]);
  check("…and no confirm link", /https?:/.test(m[0].text), false);
  check("the shopper is told we're checking", mails(a.email).length, 1);
}
lapse(a.no);
check("a claimed order is never cancelled by the clock", [(await releaseExpiredOrders(env)).expired, ord(a.no).status], [0, "Processing"]);
clear();
await remindUnpaid(env);
check("…nor its buyer reminded to pay", outbox.length, 0);
check("paying again by card is refused meanwhile", (await post(`/pay/${a.token}/card`)).status, 400);
check("tracking says it's being checked", (await call(`/orders/track?no=${a.no}&contact=${a.email}`)).body.status, "Checking your transfer");

console.log("\nStaff who haven't answered");
const noon = new Date("2026-12-22T11:00:00Z");
clear();
await nudgeStaff(env, noon);
check("nothing in the first hour", outbox.length, 0);
run("UPDATE orders SET claimed_at=datetime('now','-2 hours') WHERE no=?", a.no);
await nudgeStaff(env, new Date("2026-12-22T01:00:00Z"));
check("nothing in the middle of the night", outbox.length, 0);
await nudgeStaff(env, noon); await nudgeStaff(env, noon);
check("then a reminder, once", [outbox.length, /Still waiting/.test(outbox[0].subject)], [1, true]);
run("UPDATE orders SET claim_nudged_at=datetime('now','-4 hours') WHERE no=?", a.no);
await nudgeStaff(env, noon);
check("and another, until somebody answers", outbox.length, 2);

console.log("\nConfirming it");
let q = (await call("/admin/payments/queue", { token: superT })).body;
check("it is in the queue, with the sender's name", q.toConfirm.map((o) => [o.no, o.from, o.due]), [[a.no, "A. Okafor", 10000]]);
check("a manager can see it but not confirm it", [(await call("/admin/payments/queue", { token: managerT })).body.canConfirm, (await post(`/admin/orders/${a.no}/mark-paid`, { amount: 10000 }, managerT)).status], [false, 403]);
check("nobody signed out can", (await post(`/admin/orders/${a.no}/mark-paid`, { amount: 10000 })).status, 401);
check("the amount has to be entered", (await post(`/admin/orders/${a.no}/mark-paid`, {}, superT)).status, 400);
check("a short amount is refused", (await post(`/admin/orders/${a.no}/mark-paid`, { amount: 9000 }, superT)).status, 409);
check("still unpaid", ord(a.no).pay_status, "pending");
clear();
check("the right amount settles it", (await post(`/admin/orders/${a.no}/mark-paid`, { amount: 10000 }, superT)).status, 200);
check("…recording who confirmed it", [ord(a.no).pay_status, ord(a.no).paid_by], ["paid", "owner@shop.example"]);
check("the shopper hears at once that it's confirmed", mails(a.email).map((m) => /is confirmed/.test(m.subject)), [true]);
await runScheduled(env);
check("…and isn't thanked a second time by the cron", mails(a.email).length, 1);
check("the timeline ticks Confirmed", row("SELECT done, current FROM order_events WHERE order_no=? AND step='Confirmed'", a.no), { done: 1, current: 1 });
await post(`/admin/orders/${a.no}/mark-paid`, { amount: 10000 }, superT);
check("confirming twice pays it once", row("SELECT COUNT(*) AS n FROM payments WHERE order_no=? AND status='success'", a.no).n, 1);
check("the page says so", (await call(`/pay/${a.token}`)).body.order.state, "paid");

console.log("\nNot there, or not all of it");
const b = await place();
await post(`/pay/${b.token}/claim`);
clear();
await post(`/admin/orders/${b.no}/not-received`, {}, superT);
check("the shopper is told we couldn't find it", [mails(b.email).length, /haven't found/.test(outbox[0].subject)], [1, true]);
check("…and has another day", [ord(b.no).claimed_at, row("SELECT ROUND((julianday(pay_expires_at)-julianday('now'))*24) AS h FROM orders WHERE no=?", b.no).h], [null, 24]);
await post(`/pay/${b.token}/claim`);
check("they can say it again", ord(b.no).claimed_at !== null, true);
clear();
await post(`/admin/orders/${b.no}/not-received`, { received: 6000 }, superT);
check("part of it arrived: they're asked for exactly the rest", /₦4,000 left to pay/.test(outbox[0].subject), true);
check("the page asks for the rest too", (await call(`/pay/${b.token}`)).body.order.due, 4000);
check("a card can't charge the full price on top", (await post(`/pay/${b.token}/card`)).status, 400);
lapse(b.no);
await releaseExpiredOrders(env);
check("an order holding someone's money is never cancelled by the clock", ord(b.no).status, "Processing");
check("the rest settles it", [(await post(`/admin/orders/${b.no}/mark-paid`, { amount: 4000 }, superT)).status, ord(b.no).pay_status], [200, "paid"]);

console.log("\nNobody pays");
const c = await place();
const before = stock();
lapse(c.no); clear();
await releaseExpiredOrders(env);
check("the order is cancelled and its stock goes back", [ord(c.no).status, stock()], ["Cancelled", before + 1]);
check("the shopper is told, and how to say they did pay", [mails(c.email).length, outbox[0].text.includes(`/pay/${c.token}`)], [1, true]);
clear();
check("they had in fact paid: the claim still gets through", (await post(`/pay/${c.token}/claim`)).body.order.state, "claimed");
check("…to staff, saying it was already cancelled", /already cancelled/.test(mails("accounts@shop.example")[0].text), true);
await post(`/admin/orders/${c.no}/mark-paid`, { amount: 10000 }, superT);
check("confirming brings it back and takes the stock again", [ord(c.no).status, ord(c.no).pay_status, stock()], ["Processing", "paid", before]);

console.log("\nGoods don't leave unpaid");
const d = await place();
const setStatus = (no, status, token = superT) => call(`/admin/orders/${no}`, { method: "PATCH", body: { status }, token });
check("an unpaid order can be packed", (await setStatus(d.no, "Packed")).status, 200);
check("…but not sent out, delivered or handed over", [(await setStatus(d.no, "In transit")).status, (await setStatus(d.no, "Delivered")).status, (await setStatus(d.no, "Collected", managerT)).status], [409, 409, 409]);
check("it stays in the unpaid list", (await call("/admin/payments/queue", { token: superT })).body.awaiting.some((o) => o.no === d.no), true);
await post(`/admin/orders/${d.no}/mark-paid`, { amount: 10000 }, superT);
check("once paid, it can go", (await setStatus(d.no, "Collected")).status, 200);
await setStatus(b.no, "Cancelled");
q = (await call("/admin/payments/queue", { token: superT })).body;
check("cancelling a paid order leaves a refund on the list", q.review.map((o) => [o.no, /Refund/.test(o.review)]), [[b.no, true]]);
await post(`/admin/orders/${b.no}/review-done`, {}, superT);
check("…until someone says it's done", (await call("/admin/payments/queue", { token: superT })).body.review.length, 0);

console.log("\nCard and transfer on one order");
const hook = async (ref, amount) => {
  charges[ref] = { transaction_amount: amount, transaction_ref: ref, transaction_status: "Success", transaction_currency_id: "NGN", transaction_type: "Card" };
  const raw = JSON.stringify({ Event: "charge_successful", TransactionRef: ref, Body: { transaction_ref: ref } });
  return call("/squad/webhook", { method: "POST", raw, headers: { "x-squad-encrypted-body": createHmac("sha512", KEY).update(raw).digest("hex") } });
};
const e = await place();
await post(`/pay/${e.token}/card`);
check("opening the card page doesn't stop it being a transfer order", ord(e.no).pay, "Bank transfer");
check("…or shorten its 48 hours", row("SELECT ROUND((julianday(pay_expires_at)-julianday('now'))*24) AS h FROM orders WHERE no=?", e.no).h, 48);
const firstRef = ord(e.no).pay_ref;
await post(`/pay/${e.token}/card`);
charges[firstRef] = { transaction_amount: 1000000, transaction_ref: firstRef, transaction_status: "Success", transaction_currency_id: "NGN", transaction_type: "Card" };
lapse(e.no);
check("paid in the first of two open checkouts, webhook lost: the sweep still finds it", await releaseExpiredOrders(env), { expired: 0, rescued: 1 });
check("…and now it is a card order", ord(e.no).pay, "Card (Squad)");
const f = await place();
await post(`/pay/${f.token}/card`);
const fRef = ord(f.no).pay_ref;
await post(`/admin/orders/${f.no}/mark-paid`, { amount: 10000 }, superT);
clear();
await hook(fRef, 1000000); await hook(fRef, 1000000);
check("paid by transfer and then by card: staff are told once to refund it", [mails("accounts@shop.example").length, /Refund the second payment/.test(ord(f.no).pay_review)], [1, true]);
const g = await place({ pay: "card" });
clear();
await hook(ord(g.no).pay_ref, 500000);
check("a card charge for the wrong amount goes to staff", [ord(g.no).pay_status, mails("accounts@shop.example").length], ["pending", 1]);
lapse(g.no);
await releaseExpiredOrders(env);
check("…and the order isn't cancelled with their money taken", ord(g.no).status, "Processing");
check("an ordinary card order can't be marked paid by hand", (await post(`/admin/orders/${(await place({ pay: "card" })).no}/mark-paid`, { amount: 10000 }, superT)).status, 400);

console.log("\nWhatsApp orders");
const w = await place({ pay: "whatsapp", email: "" });
check("placed with only a phone", [w.status, (await call(`/pay/${w.token}`)).body.order.payKey], [200, "whatsapp"]);
await post(`/pay/${w.token}/claim`);
check("they can say they've paid too, and it reaches the queue", (await call("/admin/payments/queue", { token: superT })).body.toConfirm.some((o) => o.no === w.no), true);

console.log("\nWhen email is having a bad day");
resendDown = true; clear();
const h = await place();
check("the order still goes through", h.status, 200);
resendDown = false;
await runScheduled(env);
check("…and the details go out on the next cron", mails(h.email).length, 1);

console.log("\nTracking and limits");
const t = await call(`/orders/track?no=${h.no}&contact=${h.email}`);
check("tracking leads back to the payment page", [t.body.payToken, t.body.status], [h.token, "Awaiting payment"]);
check("pressing the button is rate limited", [ruleFor("POST", `/api/pay/${h.token}/claim`).binding, ruleFor("GET", `/api/pay/${h.token}`).binding], ["RL_CHECKOUT", "RL_LOOKUP"]);

console.log(failures ? `\n${failures} transfer check(s) failed.` : "\nAll bank transfer checks pass.");
process.exit(failures ? 1 : 0);
