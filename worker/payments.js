// Card settlement, through Squad (squadco.com — GTCO / HabariPay).
//
// The rule this file exists to enforce: **an order is paid when, and only when,
// the gateway confirms a successful charge for the amount this server asked for,
// in the currency it asked for.** Nothing a browser sends can settle an order,
// and nothing settles one twice.
//
// Money is handled in kobo (Squad's unit for NGN) from the moment it leaves
// `orders.total` until it comes back, so there is no rounding step in the middle
// where a naira figure and a kobo figure can drift apart.
//
// How the three legs fit together:
//
//   initiate  POST /transaction/initiate → a checkout_url the shopper is sent to.
//   redirect  Squad sends the shopper back to callback_url; the browser tells us
//             only *which order*, and we ask Squad (GET /transaction/verify/:ref)
//             what actually happened.
//   webhook   Squad's server calls us, signed with x-squad-encrypted-body
//             (HMAC-SHA512 of the body, keyed with the secret key). Even a
//             correctly signed webhook is not taken at its word: it is a nudge
//             to ask the verify endpoint, and only that answer settles.
//
// The verify-on-every-leg rule is deliberate. Squad's own docs disagree with
// themselves on small things (whether the signature covers the raw body or
// re-serialised JSON, "success" vs "Success"), and the one answer that cannot be
// forged or misread is the one we fetch from Squad ourselves with our key.
import { releaseSignupPerk } from "./signup.js";
import { sendMetaPurchase } from "./meta.js";
import { emitEvent } from "./events.js";
import { issueEarnedReward, releaseReward } from "./rewards.js";
import { getSettings, fmtNaira, displayTime } from "./util.js";
import { flagForReview, sendConfirmed, sendExpired } from "./transfers.js";

const LIVE_API = "https://api-d.squadco.com";
const SANDBOX_API = "https://sandbox-api-d.squadco.com";

// The key decides the environment: Squad issues sandbox secret keys as
// `sandbox_sk_…`, and those only work against the sandbox host. So there is no
// separate "mode" switch to forget — swap the key and the base follows it.
//
// Local testing can point the gateway at `scripts/squad-stub.mjs`. This is read
// from the Worker's own environment — never from a request — and is unset
// everywhere except a developer's `.dev.vars`.
// The key as Squad expects it. A secret pasted into a dashboard easily picks
// up a trailing line break, surrounding quotes or a "Bearer " prefix; a line
// break in particular makes the request fail before it ever leaves the Worker,
// which looks exactly like Squad being unreachable. So it is cleaned here, once.
export function squadKey(env) {
  return String(env.SQUAD_SECRET_KEY || "")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/^bearer\s+/i, "")
    .trim();
}

// Squad's secret keys are `sk_…` (live) and `sandbox_sk_…` (sandbox) — its API
// says so in its refusals. Anything else (a public `pk_` key, a key from
// another provider) can't work, and the admin says so.
export function squadMode(env) {
  const key = squadKey(env);
  if (!key) return "off";
  if (key.startsWith("sandbox_sk_")) return "test";
  if (key.startsWith("sk_")) return "live";
  return "unknown";
}
const apiBase = (env) => env.SQUAD_API_BASE || (squadKey(env).startsWith("sandbox_") ? SANDBOX_API : LIVE_API);

// What `orders.pay` says for a card order. Orders placed while the shop was on
// Paystack keep that label, so both are "card" wherever it matters (stock
// that is only held, not sold, until the money lands).
export const CARD_LABEL = "Card (Squad)";
export const CARD_LABELS = ["Card (Squad)", "Paystack"];
export const isCardOrder = (order) => CARD_LABELS.includes(order && order.pay);

// How long an unpaid card order holds its stock. Long enough to find a card and
// finish a 3-D Secure challenge, short enough that a walked-away checkout does
// not keep a bottle off the shelf all day.
export const HOLD_MINUTES = 45;

export const CURRENCY = "NGN";

// How long a bank-transfer or WhatsApp order holds its stock before the sweep
// puts it back, if nobody has confirmed the money or moved the order on — the
// "held for 48 hours" the checkout promises. Long enough that an order whose
// money landed overnight is never cancelled before staff are in. Any status
// change in the admin (Packed, Ready, …) takes the order off the clock.
// An order whose buyer says they have paid is off the clock too, until staff
// answer (worker/transfers.js).
export { TRANSFER_HOLD_HOURS } from "./transfers.js";

// Card is offered only with a key that can work. A key that isn't a Squad
// secret key at all would only fail at the last step of checkout, so until it
// is replaced shoppers see bank transfer and WhatsApp, and the admin says why.
export function cardEnabled(env) {
  const mode = squadMode(env);
  return mode === "live" || mode === "test";
}

export function toKobo(ngn) {
  return Math.round(Number(ngn) * 100);
}

// One reference per attempt. The order number is carried inside it so a payment
// can be traced from the Squad dashboard back to an order by eye, and the
// suffix keeps a retry from colliding with an abandoned first attempt. Squad
// asks for an alphanumeric reference, so the dash in "MR-10234" is dropped and
// the suffix is letters and digits only.
function newReference(no) {
  const rand = [...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${String(no).replace(/[^A-Za-z0-9]/g, "")}T${Date.now().toString(36)}${rand}`.toUpperCase();
}

async function logPayment(db, order_no, row) {
  await db
    .prepare(
      `INSERT INTO payments (order_no, reference, amount, currency, status, channel, source, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      order_no,
      row.reference || "",
      row.amount || 0,
      row.currency || CURRENCY,
      row.status,
      row.channel || null,
      row.source,
      String(row.detail || "").slice(0, 300)
    )
    .run();
}

async function squad(env, path, init) {
  try {
    const res = await fetch(apiBase(env) + path, {
      ...init,
      headers: {
        authorization: `Bearer ${squadKey(env)}`,
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": "MajesticRoobee-Shop/1.0 (+https://majesticroobee.shop)",
        ...(init && init.headers),
      },
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = { message: text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) }; }
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    return { ok: false, status: 0, body: { message: `Couldn't reach Squad: ${String(e.message || e).slice(0, 120)}` } };
  }
}

/** Squad's refusal as one readable line: status, message, field errors, and what it usually means. */
export function squadRefusal(status, body) {
  const errs = body && body.errors ? Object.entries(body.errors).map(([k, v]) => `${k}: ${[].concat(v).join(" ")}`).join("; ") : "";
  const msg = [body && (body.message || body.title), errs].filter(Boolean).join(" — ");
  const hint = status === 401 || status === 403
    ? " → the Squad secret key is wrong, or is for the other environment (live keys start sk_, sandbox keys sandbox_sk_)."
    : status === 0 ? "" : status >= 500 ? " → Squad is having trouble; try again shortly." : "";
  return `Squad ${status || "network"}: ${msg || "no reason given"}${hint}`.slice(0, 300);
}

/**
 * Admin → Integrations → "Test connection". Asks Squad about a reference that
 * can't exist: a key Squad accepts gets "invalid transaction reference" back,
 * a key it doesn't gets refused — so the key is checked without an order, a
 * charge or a customer anywhere near it.
 */
export async function testSquad(env) {
  const mode = squadMode(env);
  if (mode === "off") return { ok: false, mode, message: "No Squad secret key is set on the server (SQUAD_SECRET_KEY)." };
  const raw = String(env.SQUAD_SECRET_KEY || "");
  const cleaned = raw !== squadKey(env);
  if (mode === "unknown") {
    const k = squadKey(env);
    return { ok: false, mode, message: `The key starts "${k.slice(0, 3)}…", which isn't a Squad secret key. Use the SECRET key from Squad → Profile → API & Webhook — live keys start sk_, sandbox keys start sandbox_sk_.` };
  }
  const { status, body } = await squad(env, `/transaction/verify/MRCONNECTIONTEST${Date.now()}`);
  const authOk = status && status !== 401 && status !== 403 && status < 500;
  return {
    ok: !!authOk,
    mode,
    status,
    message: authOk
      ? `Connected to Squad (${mode === "live" ? "live — real cards are charged" : "sandbox — test cards only"}).${cleaned ? " Note: the saved key had extra spaces, quotes or a line break around it; they are being ignored, but it's worth re-saving it cleanly." : ""}`
      : squadRefusal(status, body),
  };
}

// Squad's verify answer, in the shape the settlement rule reads. Squad names
// the same facts differently in different places (verify says
// `transaction_amount` / `transaction_currency_id`; the webhook body says
// `amount` / `currency`), so both are read here and nowhere else.
function normalizeCharge(d) {
  if (!d || typeof d !== "object") return null;
  return {
    status: String(d.transaction_status || d.status || "").toLowerCase(),
    amount: Number(d.transaction_amount != null ? d.transaction_amount : d.amount),
    currency: String(d.transaction_currency_id || d.currency || "").toUpperCase(),
    reference: d.transaction_ref || d.reference || "",
    channel: String(d.transaction_type || d.channel || "").toLowerCase() || null,
  };
}

// Ask Squad what happened to a reference. Returns the normalised charge, or
// null when Squad has nothing (unknown reference, network trouble).
async function fetchCharge(env, reference) {
  const { body } = await squad(env, `/transaction/verify/${encodeURIComponent(reference)}`);
  return body && body.data && (body.success !== false) ? normalizeCharge(body.data) : null;
}

// ---- Stock reservation -------------------------------------------------
//
// Placing an order takes stock off the shelf; letting it lapse puts it back.
// Both directions live here so they can never disagree, and both are guarded by
// `orders.stock_released` so neither can be applied twice.

async function moveStock(db, no, direction) {
  const items = (await db.prepare("SELECT variant_id, qty, location_id FROM order_items WHERE order_no=?").bind(no).all()).results;
  const statements = items
    .filter((i) => i.variant_id && i.location_id)
    .map((i) =>
      direction === "release"
        ? db.prepare("UPDATE stock SET qty = qty + ? WHERE variant_id=? AND location_id=?").bind(i.qty, i.variant_id, i.location_id)
        : db.prepare("UPDATE stock SET qty = MAX(0, qty - ?) WHERE variant_id=? AND location_id=?").bind(i.qty, i.variant_id, i.location_id)
    );
  if (statements.length) await db.batch(statements);
}

// Give an order's reservation back. Returns true only if this call is the one
// that did it — the conditional UPDATE is the lock.
export async function releaseStock(db, no) {
  const r = await db.prepare("UPDATE orders SET stock_released=1 WHERE no=? AND stock_released=0").bind(no).run();
  if (!r.meta.changes) return false;
  await moveStock(db, no, "release");
  return true;
}

// Take it back — for a payment that lands after the hold lapsed, or an order a
// manager brings back from Cancelled.
export async function retakeStock(db, no) {
  const r = await db.prepare("UPDATE orders SET stock_released=0 WHERE no=? AND stock_released=1").bind(no).run();
  if (!r.meta.changes) return false;
  await moveStock(db, no, "reserve");
  return true;
}

// ---- Settlement --------------------------------------------------------

// Does what the gateway reported actually settle this order?
//
// Anyone who can reach the webhook can describe a charge; only a charge for the
// exact amount and currency this server initialized may mark an order paid.
function chargeSettles(order, data) {
  if (!data || String(data.status).toLowerCase() !== "success") return { ok: false, why: `gateway status ${data ? data.status : "unknown"}` };
  const currency = String(data.currency || "").toUpperCase();
  if (currency !== CURRENCY) return { ok: false, why: `wrong currency ${currency}` };
  const expected = order.pay_amount || toKobo(order.total);
  if (Number(data.amount) !== expected) return { ok: false, why: `amount ${data.amount} ≠ ${expected}` };
  return { ok: true };
}

// Mark an order paid — exactly once, whichever leg gets here first.
//
// The conditional UPDATE is the idempotency guard: the redirect leg and the
// webhook race by design, and only the one that actually changes a row goes on
// to touch the timeline or fire the post-purchase automation.
export async function markPaid(env, order, data, source) {
  const db = env.DB;
  const byHand = source.startsWith("manual:");
  // Paid by card with a transfer reported or part-received as well: the money
  // may have come twice, and only a look at the bank account can tell.
  const bothWays = !byHand && (order.claimed_at || order.pay_received)
    ? `Paid in full by card, but ${order.pay_received ? `${fmtNaira(order.pay_received)} had already arrived by transfer` : "the customer also said they had transferred the money"}. Check the bank account and refund the transfer if it's there.`
    : null;
  const r = await db
    .prepare(
      `UPDATE orders SET pay_status='paid', paid_at=datetime('now'), pay_channel=?, pay_expires_at=NULL,
              claimed_at=NULL, pay_review=?, paid_by=?, pay=COALESCE(?, pay)
        WHERE no=? AND pay_status<>'paid'`
    )
    // A transfer order its buyer went on to pay by card is a card order now,
    // and not a moment before the money is in.
    .bind(data.channel || null, bothWays, byHand ? source.slice(7) : null, byHand || isCardOrder(order) ? order.pay || null : CARD_LABEL, order.no)
    .run();
  await logPayment(db, order.no, {
    reference: data.reference, amount: data.amount, currency: data.currency,
    status: "success", channel: data.channel, source,
    detail: r.meta.changes ? data.detail || "settled" : "duplicate confirmation ignored",
  });
  if (!r.meta.changes) return false; // someone else settled it first

  // The hold may already have lapsed and put the goods back on the shelf. The
  // money is real, so the reservation is taken again and the discrepancy is
  // written where the fulfilment team will see it.
  const retaken = await retakeStock(db, order.no);
  // It may have been stood down when the hold lapsed; the money says
  // otherwise. Back into the queue, or it would sit paid-for and never be packed.
  await db.prepare("UPDATE orders SET status='Processing' WHERE no=? AND status='Cancelled'").bind(order.no).run();
  // The timeline: the wait is over, and only now is the order confirmed. If it
  // has already been packed, "Packed" stays the current step.
  const at = displayTime();
  await db.batch([
    db.prepare("DELETE FROM order_events WHERE order_no=? AND step='Payment not completed'").bind(order.no),
    db.prepare("UPDATE order_events SET step='Payment received', detail=?, at=?, done=1, current=0 WHERE order_no=? AND step IN ('Awaiting payment','Transfer sent','Transfer not found')")
      .bind(retaken ? "It arrived after the deadline, so we've set your items aside again" : "", at, order.no),
    db.prepare("UPDATE order_events SET done=1, at=?, current=CASE WHEN EXISTS (SELECT 1 FROM order_events e WHERE e.order_no=? AND e.current=1) THEN 0 ELSE 1 END WHERE order_no=? AND step='Confirmed' AND done=0")
      .bind(at, order.no, order.no),
  ]);
  // The purchase has earned its reward. Here rather than at checkout, because
  // an order that was placed and never paid for has earned nothing — and here
  // rather than in each payment path, because a card settlement and a bank
  // transfer a manager confirmed both arrive through this one door.
  //
  // A reward that cannot be minted must never cost the shop a settlement: the
  // money is already taken and the order is already paid, so this is logged and
  // stepped over rather than thrown.
  // Meta hears about the purchase once the money is real (and only with the
  // buyer's consent — sendMetaPurchase checks). Never throws.
  await sendMetaPurchase(env, order.no);

  let earned = null;
  try {
    earned = await issueEarnedReward(db, await getSettings(db), order);
  } catch (e) {
    console.error("reward issue failed for " + order.no, e);
  }

  // Staff confirming a transfer is news the shopper has been waiting for, so it
  // goes at once and in its own words; the usual thank-you then stays quiet, as
  // it does for an order that had already been handed over.
  const over = ["Delivered", "Collected"].includes(order.status);
  const told = byHand && !over && (await sendConfirmed(env, order, earned));

  await emitEvent(env, "order_paid", {
    skip: told || over ? ["post_purchase"] : [],
    entity: order.no,
    payload: {
      orderNo: order.no, name: order.customer, email: order.email, phone: order.phone,
      contact: order.email || order.phone, total: order.total,
      // The post-purchase automation can put the code in the email it already
      // sends, so the customer is told about it without a second message.
      ...(earned ? { rewardCode: earned.code, rewardDesc: earned.descr, rewardExpires: earned.expiresAt || "" } : {}),
    },
  });
  return true;
}

// Settle an order a human has confirmed the money for — a bank transfer that
// landed, cash at the counter. It goes through the same door as a gateway
// confirmation so the timeline, the automation and the audit log all behave
// identically, but it records *who* said so, because unlike a gateway callback
// this claim has no independent evidence behind it.
export async function markPaidManually(env, order, by, received) {
  const extra = received - (order.total - (order.pay_received || 0));
  return markPaid(
    env,
    order,
    {
      reference: `manual_${order.no}`, amount: toKobo(received), currency: CURRENCY, channel: "manual",
      detail: extra > 0 ? `settled, ${fmtNaira(extra)} over` : "settled",
    },
    `manual:${by}`
  );
}

// ---- The three entry points --------------------------------------------

// Open a checkout session for an order. The amount is read from the order row,
// never from the caller.
export async function initializePayment(env, order, origin) {
  const db = env.DB;
  const amount = toKobo(order.total);
  const reference = newReference(order.no);
  const email = (order.email || "").trim();
  if (!email) return { error: "An email address is needed to pay by card." };

  const { ok, status, body } = await squad(env, "/transaction/initiate", {
    method: "POST",
    body: JSON.stringify({
      email,
      amount,
      currency: CURRENCY,
      initiate_type: "inline",
      transaction_ref: reference,
      customer_name: String(order.customer || "").slice(0, 100) || undefined,
      // Our own parameter, so the return page knows which order to ask about
      // whatever Squad appends after it.
      callback_url: `${origin}/?sqorder=${encodeURIComponent(order.no)}`,
      payment_channels: ["card", "bank", "ussd", "transfer"],
      metadata: { order_no: order.no },
      // The shop absorbs the gateway fee; the shopper pays the price they saw.
      pass_charge: false,
    }),
  });

  const url = ok && body && body.data ? body.data.checkout_url : null;
  if (!url) {
    // Squad's own words, with the status, go in the payment log the admin
    // reads (Integrations → Payments) — "Authentication failed" and "Key must
    // start with sk_" each say exactly what to fix.
    const detail = squadRefusal(status, body);
    console.error(`Squad initiate failed for ${order.no}: ${detail}`);
    await logPayment(db, order.no, { reference, amount, status: "failed", source: "init", detail });
    return { error: "We couldn't reach the payment gateway. Your order hasn't been charged." };
  }
  const ref = (body.data && body.data.transaction_ref) || reference;

  await db
    // Opening a card checkout never shortens a longer hold the shopper was
    // promised, and never restarts the clock on a transfer they say they sent.
    .prepare(
      `UPDATE orders SET pay_ref=?, pay_amount=?,
              pay_expires_at=CASE WHEN claimed_at IS NOT NULL THEN NULL ELSE MAX(COALESCE(pay_expires_at, ''), datetime('now', ?)) END
        WHERE no=?`
    )
    .bind(ref, amount, `+${HOLD_MINUTES} minutes`, order.no)
    .run();
  await logPayment(db, order.no, { reference: ref, amount, status: "initialized", source: "init", detail: "checkout opened" });
  return { url, reference: ref };
}

// The redirect leg: the shopper is back from Squad and we ask the gateway
// directly what happened, rather than believing the URL they arrived on.
export async function verifyPayment(env, no) {
  const db = env.DB;
  const order = await db.prepare("SELECT * FROM orders WHERE no=?").bind(no).first();
  if (!order) return { error: "Order not found.", status: 404 };
  if (order.pay_status === "paid") return { paid: true };
  if (!cardEnabled(env) || !order.pay_ref) return { paid: false };
  return { paid: await settleAnyAttempt(env, order, "verify") };
}

// Each press of "Pay" opens a checkout with its own reference, and a shopper
// can go back and finish an earlier one. So every checkout this order opened is
// asked about, newest first, not only the latest.
async function settleAnyAttempt(env, order, source) {
  const opened = (await env.DB.prepare("SELECT reference FROM payments WHERE order_no=? AND status='initialized' ORDER BY id DESC LIMIT 6").bind(order.no).all()).results;
  for (const ref of new Set([order.pay_ref, ...opened.map((p) => p.reference)])) {
    if (ref && (await settleFromGateway(env, { ...order, pay_ref: ref }, source))) return true;
  }
  return false;
}

// Ask Squad about an order's current reference and settle it if, and only if,
// the answer is a successful charge for exactly what we asked. Shared by the
// redirect leg, the webhook and the sweep, so all three apply one rule.
async function settleFromGateway(env, order, source) {
  const data = await fetchCharge(env, order.pay_ref);
  const verdict = chargeSettles(order, data);
  if (!verdict.ok) {
    // A shopper who simply hasn't finished paying is the ordinary case and not
    // worth a log line; a charge that came back *wrong* very much is.
    if (data && data.status === "success") {
      const seen = await env.DB.prepare("SELECT 1 FROM payments WHERE reference=? AND status='mismatch'").bind(order.pay_ref).first();
      await logPayment(env.DB, order.no, {
        reference: order.pay_ref, amount: data.amount, currency: data.currency,
        status: "mismatch", channel: data.channel, source, detail: verdict.why,
      });
      // Real money, wrong amount: somebody has to decide what happens to it.
      if (!seen) {
        await flagForReview(env, order, `Squad took ${data.currency === CURRENCY ? fmtNaira(data.amount / 100) : `${data.amount / 100} ${data.currency}`} by card for this order, which isn't the ${fmtNaira(order.total)} it costs. Check it in Squad, then refund the customer or accept the payment.`);
      }
    }
    return false;
  }
  await markPaid(env, order, { ...data, reference: order.pay_ref }, source);
  return true;
}

// Timing-safe compare of two hex digests.
function sameDigest(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacHex(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// x-squad-encrypted-body is HMAC-SHA512 of the payload, keyed with the secret
// key, hex (Squad's samples upper-case it). Their samples disagree on whether
// the raw body or re-serialised JSON is hashed, so both are accepted — each
// still needs the secret key to produce, so neither widens who can sign.
export async function verifySignature(secret, raw, signature) {
  const sig = String(signature || "").trim().toLowerCase();
  if (!secret || !/^[0-9a-f]{128}$/.test(sig)) return false;
  if (sameDigest(await hmacHex(secret, raw), sig)) return true;
  let reserialised = null;
  try { reserialised = JSON.stringify(JSON.parse(raw)); } catch { return false; }
  return reserialised !== raw && sameDigest(await hmacHex(secret, reserialised), sig);
}

// The server-to-server leg. Authoritative in *timing* — it arrives even when
// the shopper closes the tab on the bank's 3-D Secure page — but its contents
// are only a pointer: the order is settled by what the verify endpoint says.
export async function handleWebhook(env, raw, signature) {
  if (!cardEnabled(env)) return { status: 400, text: "not configured" };
  if (raw.length > 64 * 1024) return { status: 413, text: "too large" };
  if (!(await verifySignature(squadKey(env), raw, signature))) return { status: 401, text: "invalid signature" };

  let event;
  try { event = JSON.parse(raw); } catch { return { status: 400, text: "bad payload" }; }
  const name = String(event.Event || event.event || "").toLowerCase();
  // Only successful charges settle anything. Anything else is acknowledged so
  // Squad doesn't keep retrying it.
  if (name && name !== "charge_successful") return { status: 200, text: "ignored" };

  const body = event.Body || event.body || event.data || {};
  const reference = body.transaction_ref || event.TransactionRef || "";
  // Resolve the order from the reference we issued; the metadata is a fallback
  // for a charge created outside this flow.
  const db = env.DB;
  const meta = body.meta || body.metadata || {};
  const order =
    (reference && (await db.prepare("SELECT * FROM orders WHERE pay_ref=?").bind(reference).first())) ||
    (meta.order_no && (await db.prepare("SELECT * FROM orders WHERE no=?").bind(String(meta.order_no)).first()));
  if (!order) return { status: 200, text: "no matching order" };
  if (order.pay_status === "paid") {
    await checkSecondPayment(env, order, reference);
    return { status: 200, text: "already settled" };
  }
  // A webhook for an older attempt on an order that has since been re-opened
  // with a new reference: verify the reference the webhook names, not the
  // current one, so a payment against the first checkout still counts.
  const target = reference && reference !== order.pay_ref ? { ...order, pay_ref: reference } : order;
  const ok = await settleFromGateway(env, target, "webhook");
  return { status: 200, text: ok ? "ok" : "not settled" };
}

// A charge for an order that is already paid is usually Squad repeating itself.
// But a shopper can pay twice: by card and by transfer, or in two open
// checkouts. The second payment is theirs, so staff are told to give it back.
async function checkSecondPayment(env, order, reference) {
  if (!reference || (reference === order.pay_ref && order.pay_channel !== "manual")) return;
  const known = await env.DB.prepare("SELECT 1 FROM payments WHERE reference=? AND status IN ('success','duplicate','mismatch')").bind(reference).first();
  if (known) return;
  const data = await fetchCharge(env, reference);
  if (!data || data.status !== "success") return;
  await logPayment(env.DB, order.no, {
    reference, amount: data.amount, currency: data.currency, status: "duplicate", channel: data.channel, source: "webhook", detail: "paid again after the order was settled",
  });
  await flagForReview(env, order, `This order was already paid, and Squad has now taken another ${fmtNaira(data.amount / 100)} by card (${reference}). Refund the second payment in Squad.`);
}

// Re-open payment on an order that was placed but never paid for — the shopper
// closed the tab, the card was declined, or they picked bank transfer and
// changed their mind.
export async function resumePayment(env, order, origin) {
  if (order.pay_status === "paid") return { error: "This order is already paid." };
  if (!cardEnabled(env)) return { error: "Card payment isn't available right now." };
  if (order.status === "Cancelled") return { error: "This order was cancelled — please place a new one." };
  // A card would charge the whole total again.
  if (order.pay_received) return { error: "We've already received part of this payment. Please send the rest by bank transfer." };
  if (order.claimed_at) return { error: "You've told us you've paid for this order. We're checking for your transfer now." };
  // It stays a transfer order until a card payment actually succeeds: opening
  // the card page and changing your mind must not lose the transfer.
  return initializePayment(env, order, origin);
}

// ---- The sweep ---------------------------------------------------------

// Cron: let unpaid orders lapse and put their stock back.
//
// Each one is verified with the gateway first. A shopper can pay in the last
// second before the hold runs out, and a webhook can be delayed; expiring an
// order that has actually been paid for would be the worst bug in this file.
export async function releaseExpiredOrders(env) {
  const db = env.DB;
  const stale = (await db.prepare(
    `SELECT * FROM orders
      WHERE pay_status='pending' AND stock_released=0 AND status='Processing'
        AND pay_expires_at IS NOT NULL AND pay_expires_at <= datetime('now')
        AND claimed_at IS NULL AND pay_received=0 AND COALESCE(pay_review,'')=''
      LIMIT 50`
  ).all()).results;

  let expired = 0;
  let rescued = 0;
  for (const order of stale) {
    if (cardEnabled(env) && order.pay_ref) {
      if (await settleAnyAttempt(env, order, "sweep")) {
        rescued++;
        continue;
      }
    }
    // Cancelled in one conditional step, before anything is given back: the
    // shopper may have pressed "I have made this transfer", or the gateway
    // turned up money for the wrong amount, since the list was read.
    const lapsed = await db
      .prepare(
        `UPDATE orders SET pay_status='expired', status='Cancelled'
          WHERE no=? AND pay_status='pending' AND status='Processing' AND claimed_at IS NULL AND COALESCE(pay_review,'')=''`
      )
      .bind(order.no)
      .run();
    if (!lapsed.meta.changes) continue;
    await releaseStock(db, order.no);
    // A sign-up gift or reward code this order was carrying waits for the next.
    await releaseSignupPerk(db, order.no);
    if (order.reward_code) await releaseReward(db, order.reward_code, order.no);
    await db.prepare("UPDATE order_events SET current=0 WHERE order_no=?").bind(order.no).run();
    await db
      .prepare("INSERT INTO order_events (order_no, step, detail, at, done, current, sort) VALUES (?, 'Payment not completed', 'The order was released and the items returned to stock.', NULL, 1, 1, 9)")
      .bind(order.no)
      .run();
    await logPayment(db, order.no, {
      reference: order.pay_ref || "", amount: order.pay_amount || 0,
      status: "expired", source: "sweep", detail: "unpaid at the deadline",
    });
    await sendExpired(env, order);
    expired++;
  }
  return { expired, rescued };
}

// Exported for the unit tests, which exercise the settlement rules directly.
export const _internals = { chargeSettles, sameDigest, newReference, normalizeCharge };
