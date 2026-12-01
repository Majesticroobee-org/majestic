// Settlement rules, exercised directly.
//
// These are the assertions that protect money: a charge only settles the order
// it was raised for, at the amount and in the currency this server asked for;
// an order settles exactly once however many callbacks arrive; and an unpaid
// order eventually gives its stock back — unless it turns out to have been paid
// for after all.
import {
  markPaid, handleWebhook, verifySignature, releaseExpiredOrders, toKobo, squadMode, squadKey, squadRefusal, testSquad, initializePayment, cardEnabled, _internals,
} from "../worker/payments.js";

const { chargeSettles, sameDigest, newReference, normalizeCharge } = _internals;

let failures = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`);
};

// ---- A D1 stand-in ------------------------------------------------------
//
// Enough of the interface for these paths: statements are recorded so a test
// can assert what was written, SELECTs are answered from a small table map, and
// UPDATEs report how many rows they changed so idempotency can be observed.

function fakeDb({ orders = [], items = [], updates = {} } = {}) {
  const log = [];
  const table = (sql) => (sql.match(/(?:FROM|INTO|UPDATE)\s+(\w+)/i) || [])[1];
  const mk = (sql) => ({
    _args: [],
    bind(...args) { this._args = args; return this; },
    async run() {
      log.push({ sql, args: this._args });
      const t = table(sql);
      // `updates` lets a test say "this UPDATE matched a row" (1) or "someone
      // beat you to it" (0) — the conditional-update idempotency guard.
      const changes = /^\s*UPDATE/i.test(sql) ? (updates[t] !== undefined ? updates[t] : 1) : 1;
      return { meta: { changes, last_row_id: log.length } };
    },
    async first() {
      log.push({ sql, args: this._args });
      if (/FROM orders/i.test(sql)) {
        const [key] = this._args;
        return orders.find((o) => o.no === key || o.pay_ref === key) || null;
      }
      return null;
    },
    async all() {
      log.push({ sql, args: this._args });
      if (/FROM order_items/i.test(sql)) return { results: items };
      if (/FROM orders/i.test(sql)) return { results: orders };
      return { results: [] };
    },
  });
  return {
    log,
    prepare: (sql) => mk(sql),
    batch: async (statements) => { for (const s of statements) await s.run(); return []; },
  };
}

const ORDER = {
  no: "MR-10001", customer: "Ada", email: "ada@example.com", phone: "08030000000",
  total: 42500, pay_amount: 4250000, pay_status: "pending", status: "Processing",
  pay_ref: "MR10001TABC", stock_released: 0,
};

const wrote = (db, re) => db.log.filter((l) => re.test(l.sql)).length;

// ---- 1. What settles an order, and what doesn't -------------------------

check("exact amount in naira settles", chargeSettles(ORDER, { status: "success", currency: "NGN", amount: 4250000 }).ok, true);
check("a short payment does not settle", chargeSettles(ORDER, { status: "success", currency: "NGN", amount: 100 }).ok, false);
check("an overpayment does not settle either", chargeSettles(ORDER, { status: "success", currency: "NGN", amount: 9999999 }).ok, false);
check("a foreign currency does not settle", chargeSettles(ORDER, { status: "success", currency: "USD", amount: 4250000 }).ok, false);
check("a failed charge does not settle", chargeSettles(ORDER, { status: "failed", currency: "NGN", amount: 4250000 }).ok, false);
check("nothing at all does not settle", chargeSettles(ORDER, null).ok, false);
// An order written before pay_amount existed falls back to its naira total.
check("legacy order without pay_amount falls back to total", chargeSettles({ ...ORDER, pay_amount: null }, { status: "success", currency: "NGN", amount: 4250000 }).ok, true);
check("naira converts to kobo", toKobo(42500), 4250000);

// ---- 2. Digest comparison ----------------------------------------------

check("identical digests match", sameDigest("abc123", "abc123"), true);
check("differing digests don't", sameDigest("abc123", "abc124"), false);
check("a shorter digest doesn't", sameDigest("abc123", "abc12"), false);
check("a missing signature doesn't", sameDigest("abc123", undefined), false);

// ---- 3. A webhook is only believed when it is signed — and even then, only
//         Squad's own verify endpoint settles anything -------------------

const SECRET = "sandbox_sk_majestic";
const env = (db, extra = {}) => ({ DB: db, SQUAD_SECRET_KEY: SECRET, ...extra });
// Squad's documented payload: Event / TransactionRef / Body.
const webhook = (over = {}) => JSON.stringify({
  Event: "charge_successful", TransactionRef: ORDER.pay_ref,
  Body: { amount: 4250000, transaction_ref: ORDER.pay_ref, gateway_ref: ORDER.pay_ref + "_1_1", transaction_status: "Success",
    email: ORDER.email, currency: "NGN", transaction_type: "Card", meta: { order_no: ORDER.no }, ...over },
});
const body = webhook();
const hmac = async (raw) => {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(raw));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
// Squad's samples send the digest upper-case.
const sign = async (raw) => (await hmac(raw)).toUpperCase();
const goodSig = await sign(body);

// The verify endpoint, as Squad answers it. Each test sets what Squad "says".
let squadSays = null;
let verifyCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  if (String(url).includes("/transaction/verify/")) {
    verifyCalls++;
    if (!squadSays) return new Response(JSON.stringify({ status: 400, success: false, message: "Invalid transaction reference", data: {} }), { status: 400 });
    return new Response(JSON.stringify({ status: 200, success: true, message: "Success", data: squadSays }), { headers: { "content-type": "application/json" } });
  }
  throw new Error("unexpected fetch " + url);
};
const paidInFull = { transaction_amount: 4250000, transaction_ref: ORDER.pay_ref, transaction_status: "Success", transaction_currency_id: "NGN", transaction_type: "Card" };

check("an upper-case signature verifies", await verifySignature(SECRET, body, goodSig), true);
check("a lower-case one does too", await verifySignature(SECRET, body, goodSig.toLowerCase()), true);
check("a tampered amount doesn't", await verifySignature(SECRET, body.replace("4250000", "4250001"), goodSig), false);
check("a tampered reference doesn't", await verifySignature(SECRET, body.replace(/MR10001TABC/g, "MR10002TABC"), goodSig), false);
check("the wrong key doesn't", await verifySignature("sandbox_sk_other", body, goodSig), false);
check("garbage doesn't", await verifySignature(SECRET, body, "deadbeef"), false);
{
  // Squad's Node sample hashes JSON.stringify(parsed body): a pretty-printed
  // raw body signed that way must still verify — but only with the key.
  const pretty = JSON.stringify(JSON.parse(body), null, 2);
  check("a signature over re-serialised JSON verifies", await verifySignature(SECRET, pretty, await sign(body)), true);
}

{
  const db = fakeDb({ orders: [ORDER] });
  const r = await handleWebhook(env(db), body, "deadbeef");
  check("an unsigned webhook is rejected", r.status, 401);
  check("...and writes nothing", wrote(db, /UPDATE orders/), 0);
}

{
  squadSays = paidInFull; verifyCalls = 0;
  const db = fakeDb({ orders: [ORDER] });
  const r = await handleWebhook(env(db), body, goodSig);
  check("a signed webhook Squad confirms settles the order", r.status, 200);
  check("...after asking Squad's verify endpoint", verifyCalls, 1);
  check("...and marks it paid", wrote(db, /UPDATE orders SET pay_status='paid'/), 1);
}

{
  // Signed and claiming the full amount — but Squad, asked directly, says the
  // charge didn't go through. The verify answer wins.
  squadSays = { ...paidInFull, transaction_status: "failed" };
  const db = fakeDb({ orders: [ORDER] });
  const r = await handleWebhook(env(db), body, goodSig);
  check("a signed webhook Squad does not confirm settles nothing", [r.status, wrote(db, /UPDATE orders SET pay_status='paid'/)], [200, 0]);
}

{
  // The dangerous one: a charge for a trivial amount against a ₦42,500 order.
  squadSays = { ...paidInFull, transaction_amount: 100 };
  const cheap = webhook({ amount: 100 });
  const db = fakeDb({ orders: [ORDER] });
  const r = await handleWebhook(env(db), cheap, await sign(cheap));
  check("a ₦1 charge does not settle a ₦42,500 order", wrote(db, /UPDATE orders SET pay_status='paid'/), 0);
  check("...and the mismatch is recorded", wrote(db, /INSERT INTO payments/), 1);
  check("...and the webhook is still acknowledged", r.status, 200);
}

{
  squadSays = { ...paidInFull, transaction_currency_id: "USD" };
  const db = fakeDb({ orders: [ORDER] });
  await handleWebhook(env(db), body, goodSig);
  check("a charge in dollars does not settle a naira order", wrote(db, /UPDATE orders SET pay_status='paid'/), 0);
}

{
  squadSays = paidInFull;
  const db = fakeDb({ orders: [] });
  const r = await handleWebhook(env(db), body, goodSig);
  check("a webhook for an unknown order is acknowledged, not actioned", [r.status, wrote(db, /UPDATE orders SET pay_status='paid'/)], [200, 0]);
}

{
  const other = JSON.stringify({ Event: "refund_successful", TransactionRef: ORDER.pay_ref, Body: {} });
  const db = fakeDb({ orders: [ORDER] });
  const r = await handleWebhook(env(db), other, await sign(other));
  check("other events are acknowledged and ignored", [r.status, r.text], [200, "ignored"]);
}

{
  const db = fakeDb({ orders: [ORDER] });
  const r = await handleWebhook({ DB: db }, body, goodSig);
  check("with no key configured, the webhook refuses", r.status, 400);
}

check("lower-case 'success' from Squad also settles", chargeSettles(ORDER, normalizeCharge({ ...paidInFull, transaction_status: "success" })).ok, true);
check("the webhook body's field names read the same", normalizeCharge({ amount: 5, currency: "ngn", transaction_status: "Success", transaction_ref: "X" }), { status: "success", amount: 5, currency: "NGN", reference: "X", channel: null });
check("a reference is alphanumeric for Squad", /^[A-Z0-9]+$/.test(newReference("MR-10234")), true);
check("...carries the order number", newReference("MR-10234").startsWith("MR10234T"), true);
check("...and differs per attempt", newReference("MR-1") !== newReference("MR-1"), true);
check("a sandbox key points at the sandbox", squadMode({ SQUAD_SECRET_KEY: "sandbox_sk_x" }), "test");
check("any other key is live", squadMode({ SQUAD_SECRET_KEY: "sk_live_or_whatever" }), "live");
check("no key, no card payments", squadMode({}), "off");

// ---- 4. An order settles exactly once ----------------------------------

{
  // The redirect leg and the webhook race by design. The loser's UPDATE matches
  // no rows, and it must stop there — a second order_paid event means the
  // customer gets the post-purchase mail twice.
  const db = fakeDb({ orders: [ORDER], updates: { orders: 0 } });
  const settled = await markPaid({ DB: db }, ORDER, { reference: ORDER.pay_ref, amount: 4250000, currency: "NGN", channel: "card" }, "webhook");
  check("the second confirmation to arrive settles nothing", settled, false);
  check("...and emits no order_paid event", wrote(db, /INSERT INTO events/), 0);
  check("...but is still written to the payment log", wrote(db, /INSERT INTO payments/), 1);
}

{
  const db = fakeDb({ orders: [ORDER], updates: { orders: 1 } });
  const settled = await markPaid({ DB: db }, ORDER, { reference: ORDER.pay_ref, amount: 4250000, currency: "NGN", channel: "card" }, "verify");
  check("the first confirmation settles the order", settled, true);
  check("...and emits exactly one order_paid event", wrote(db, /INSERT INTO events/), 1);
}

// ---- 5. Unpaid orders give their stock back ----------------------------

{
  // No gateway configured, so nothing can be rescued: the order lapses.
  const lapsed = { ...ORDER, pay_expires_at: "2020-01-01 00:00:00" };
  const db = fakeDb({ orders: [lapsed], items: [{ variant_id: 7, qty: 2, location_id: "abuja" }] });
  const r = await releaseExpiredOrders({ DB: db });
  check("a lapsed order is expired", r, { expired: 1, rescued: 0 });
  check("...and its stock is added back", wrote(db, /UPDATE stock SET qty = qty \+ \?/), 1);
  check("...and it is marked cancelled", wrote(db, /status='Cancelled'/), 1);
}

{
  // Paid in the last second before the hold ran out — the sweep must notice
  // rather than cancelling an order the customer has already been charged for.
  const lapsed = { ...ORDER, pay_expires_at: "2020-01-01 00:00:00" };
  squadSays = paidInFull;
  const db = fakeDb({ orders: [lapsed], updates: { orders: 1 } });
  const r = await releaseExpiredOrders(env(db));
  check("an order paid at the last second is rescued, not cancelled", r, { expired: 0, rescued: 1 });
  check("...and its stock is not released", wrote(db, /UPDATE stock SET qty = qty \+ \?/), 0);
}

{
  // Squad unreachable: the order lapses rather than being held forever.
  const lapsed = { ...ORDER, pay_expires_at: "2020-01-01 00:00:00" };
  globalThis.fetch = async () => { throw new Error("network down"); };
  const db = fakeDb({ orders: [lapsed], items: [{ variant_id: 7, qty: 2, location_id: "abuja" }] });
  const r = await releaseExpiredOrders(env(db));
  check("with Squad unreachable, a lapsed order still expires", r, { expired: 1, rescued: 0 });
}
globalThis.fetch = realFetch;

// ---- 6. A key pasted with junk around it still works; a wrong key says so --

check("a trailing line break is ignored", squadKey({ SQUAD_SECRET_KEY: "sk_abc123\n" }), "sk_abc123");
check("…so are quotes and a Bearer prefix", squadKey({ SQUAD_SECRET_KEY: ' "Bearer sk_abc123" ' }), "sk_abc123");
check("a public key is flagged, not used", squadMode({ SQUAD_SECRET_KEY: "pk_live_abc" }), "unknown");
check("…and card isn't offered at checkout with it", [cardEnabled({ SQUAD_SECRET_KEY: "pk_live_abc" }), cardEnabled({ SQUAD_SECRET_KEY: "sk_x" })], [false, true]);
check("a sandbox key is the sandbox", squadMode({ SQUAD_SECRET_KEY: "sandbox_sk_abc" }), "test");
check("a refusal reads as Squad's own words plus what to do",
  squadRefusal(403, { message: "API key is empty or invalid. Key must start with sk_" }).startsWith("Squad 403: API key is empty or invalid. Key must start with sk_ → the Squad secret key is wrong"), true);
check("field errors are spelled out", squadRefusal(400, { title: "One or more validation errors occurred.", errors: { email: ["The email field is required."] } }),
  "Squad 400: One or more validation errors occurred. — email: The email field is required.");

{
  let sentAuth = "";
  globalThis.fetch = async (url, init) => {
    sentAuth = init.headers.authorization;
    return new Response(JSON.stringify({ status: 200, success: true, data: { checkout_url: "https://pay.squadco.com/X", transaction_ref: "X" } }), { headers: { "content-type": "application/json" } });
  };
  const db = fakeDb({ orders: [ORDER] });
  const r = await initializePayment({ DB: db, SQUAD_SECRET_KEY: "sk_live_key\r\n" }, { no: "MR-1", total: 100, email: "a@b.co" }, "https://shop.example");
  check("a key saved with a line break still opens a checkout", [r.url, sentAuth], ["https://pay.squadco.com/X", "Bearer sk_live_key"]);
}

{
  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, message: "Authentication failed", data: {} }), { status: 403 });
  const db = fakeDb({ orders: [ORDER] });
  const r = await initializePayment({ DB: db, SQUAD_SECRET_KEY: "sk_wrong" }, { no: "MR-2", total: 100, email: "a@b.co" }, "https://shop.example");
  const logged = db.log.find((l) => /INSERT INTO payments/.test(l.sql));
  check("a refused checkout tells the shopper it wasn't charged", /hasn't been charged/.test(r.error), true);
  check("…and logs Squad's reason for the admin", /Squad 403: Authentication failed/.test(logged.args[7]), true);
}

{
  // A stand-in Squad: verify answers "invalid reference" to a good key; what
  // initiate says depends on the case.
  const squadWith = (initiate) => async (url, init) => {
    if (String(url).includes("/transaction/verify/")) return new Response(JSON.stringify({ status: 400, success: false, message: "Invalid transaction reference", data: {} }), { status: 400 });
    return initiate(JSON.parse(init.body));
  };
  const opened = () => new Response(JSON.stringify({ status: 200, success: true, data: { checkout_url: "https://pay.squadco.com/T" } }), { headers: { "content-type": "application/json" } });
  const unauthorised = () => new Response(JSON.stringify({ status: 400, success: false, message: "Merchant is unauthorized to initiate this transaction", data: {} }), { status: 400 });

  globalThis.fetch = squadWith(() => opened());
  const ok = await testSquad({ SQUAD_SECRET_KEY: "sk_good" });
  check("Test connection: a key Squad accepts, and a checkout opens", [ok.ok, ok.mode, /test checkout opened/.test(ok.message)], [true, "live", true]);

  globalThis.fetch = squadWith((b) => (b.payment_channels ? unauthorised() : opened()));
  const fields = await testSquad({ SQUAD_SECRET_KEY: "sk_good" });
  check("Test connection: when only the optional fields are refused, it says so", [fields.ok, /minimal request/.test(fields.message)], [true, true]);

  globalThis.fetch = squadWith(() => unauthorised());
  const acct = await testSquad({ SQUAD_SECRET_KEY: "sk_good" });
  check("Test connection: an account Squad hasn't cleared is named as the problem", [acct.ok, /hasn't cleared this merchant account/.test(acct.message)], [false, true]);

  {
    // A real checkout: the full request is refused, the minimal one opens.
    const sent = [];
    globalThis.fetch = squadWith((b) => { sent.push(b); return b.payment_channels ? unauthorised() : opened(); });
    const db = fakeDb({ orders: [ORDER] });
    const r = await initializePayment({ DB: db, SQUAD_SECRET_KEY: "sk_good" }, { no: "MR-3", total: 100, email: "a@b.co" }, "https://shop.example");
    check("a checkout refused for its optional fields retries with the minimal request and opens", [r.url, sent.length, !!sent[1] && !("payment_channels" in sent[1])], ["https://pay.squadco.com/T", 2, true]);
    check("…with a fresh reference", sent[0].transaction_ref !== sent[1].transaction_ref, true);
  }
  {
    const sent = [];
    globalThis.fetch = squadWith((b) => { sent.push(b); return unauthorised(); });
    const db = fakeDb({ orders: [ORDER] });
    const r = await initializePayment({ DB: db, SQUAD_SECRET_KEY: "sk_good" }, { no: "MR-4", total: 100, email: "a@b.co" }, "https://shop.example");
    const logged = db.log.filter((l) => /INSERT INTO payments/.test(l.sql)).map((l) => l.args[7]).join(" ");
    check("an account Squad refuses outright: one retry, then a clear note for the admin", [!!r.error, sent.length, /contact Squad support/.test(logged)], [true, 2, true]);
  }

  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, message: "Authentication failed", data: {} }), { status: 403 });
  const bad = await testSquad({ SQUAD_SECRET_KEY: "sk_bad" });
  check("Test connection: a key it refuses, with the reason", [bad.ok, /Authentication failed/.test(bad.message)], [false, true]);
  const pk = await testSquad({ SQUAD_SECRET_KEY: "pk_live_x" });
  check("Test connection: a public key is named as the problem", [pk.ok, /isn't a Squad secret key/.test(pk.message)], [false, true]);
  check("Test connection: no key", (await testSquad({})).message.includes("No Squad secret key"), true);
  globalThis.fetch = realFetch;
}

console.log(failures ? `\n${failures} payment case(s) failed.` : "\nAll payment cases pass.");
process.exit(failures ? 1 : 0);
