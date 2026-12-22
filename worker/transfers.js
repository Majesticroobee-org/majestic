// Bank transfers (and WhatsApp orders, which are paid the same way).
//
// Nobody but a person looking at the bank account can say this money arrived,
// so the job here is to make sure a person always does. The life of an order:
//
//   placed      Not confirmed. The shopper sees the account, the amount and the
//               deadline on /pay/<token>, and gets the same by email.
//   reminded    A day before the deadline, and again three hours before.
//   claimed     The shopper pressed "I have made this transfer". Staff are
//               emailed at once and the deadline stops: an order somebody says
//               they paid for is never cancelled by a clock, only by a person.
//   chased      A claim nobody has answered is emailed to staff again, and
//               again, through the working day until it is.
//   confirmed   Staff saw the money (Admin → Payments). markPaid settles it.
//   not found   Staff looked and it wasn't there, or it was short. The shopper
//               is told exactly that and the clock starts again.
//   expired     Nobody paid and nobody said they had. Cancelled, stock back,
//               and the shopper is told how to say "but I did pay".
//
// Every email goes through a row in `automations`, so each is visible,
// switchable and retried from the admin like the rest.
import { getSettings, fmtNaira, displayTime } from "./util.js";
import { sendAutomation } from "./events.js";
import { ownerEmails, cleanEmail } from "./staff-login.js";
import { bankAccount, bankLines } from "../src/lib/bank.js";

export const TRANSFER_HOLD_HOURS = 48;
// After "we couldn't find it", how long they have to sort it out.
export const RECHECK_HOURS = 24;
// A claim is chased after an hour, then every three, 8am–8pm Lagos time.
const FIRST_NUDGE_HOURS = 1;
const NUDGE_HOURS = 3;

const CARD = ["Card (Squad)", "Paystack"];
const isCard = (o) => CARD.includes(o.pay);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const newPayToken = () => [...crypto.getRandomValues(new Uint8Array(20))].map((b) => b.toString(16).padStart(2, "0")).join("");
const asDate = (s) => (s ? new Date(String(s).replace(" ", "T") + "Z") : null);
/** "Thu, Dec 24, 3:45 PM", in Lagos time. */
export const dueLabel = (s) => {
  const d = asDate(s);
  return d ? `${d.toLocaleDateString("en-US", { weekday: "short", timeZone: "Africa/Lagos" })}, ${displayTime(d)}` : "";
};
export const amountDue = (o) => Math.max(0, o.total - (o.pay_received || 0));
const firstName = (o) => String(o.customer || "").trim().split(/\s+/)[0] || "there";
const siteOf = (env, settings, origin) => String(origin || settings.siteUrl || env.SITE_URL || "").replace(/\/$/, "");
const readOrder = (db, no) => db.prepare("SELECT * FROM orders WHERE no=?").bind(no).first();

/** The order's payment link, minting its token if it was written without one. */
export async function payTokenFor(db, order) {
  if (order.pay_token) return order.pay_token;
  await db.prepare("UPDATE orders SET pay_token=? WHERE no=? AND pay_token IS NULL").bind(newPayToken(), order.no).run();
  const row = await db.prepare("SELECT pay_token FROM orders WHERE no=?").bind(order.no).first();
  return row ? row.pay_token : "";
}
const payLink = async (env, settings, order, origin) => {
  const site = siteOf(env, settings, origin);
  const token = site ? await payTokenFor(env.DB, order) : "";
  return token ? `${site}/pay/${token}` : "";
};

/** Where an order stands, in one word — the page and tracking both read this. */
export function payState(o) {
  if (o.pay_status === "paid") return "paid";
  if (o.claimed_at) return "claimed";
  if (o.status === "Cancelled") return "closed";
  return "awaiting";
}

/** What the payment page is given. No address, phone or email: only the link proves who is looking. */
export function payView(o, settings, { card, email }) {
  return {
    no: o.no,
    name: firstName(o),
    payerName: o.claim_name || o.customer,
    state: payState(o),
    cancelled: o.status === "Cancelled",
    pay: o.pay,
    payKey: isCard(o) ? "card" : o.pay === "WhatsApp" ? "whatsapp" : "transfer",
    method: o.method,
    total: o.total,
    totalLabel: fmtNaira(o.total),
    received: o.pay_received || 0,
    receivedLabel: fmtNaira(o.pay_received || 0),
    due: amountDue(o),
    dueAmountLabel: fmtNaira(amountDue(o)),
    dueAt: o.pay_expires_at ? asDate(o.pay_expires_at).toISOString() : "",
    dueLabel: dueLabel(o.pay_expires_at),
    notFound: !!o.claim_rejected_at,
    bank: bankAccount(settings),
    emailed: !!email && !!o.email,
    canCard: !!card && !!o.email && !o.pay_received,
    gift: o.gift_note || "",
  };
}

// ---- Who hears about it ------------------------------------------------------

/**
 * The people who can confirm a payment: the addresses set for it in Settings,
 * or else the owners and every active super admin, or else the shop's own inbox.
 */
export async function staffRecipients(env, settings) {
  const set = String(settings.paymentAlertEmails || "").split(/[\s,;]+/).map(cleanEmail).filter((e) => EMAIL_RE.test(e));
  if (set.length) return [...new Set(set)];
  const rows = (await env.DB.prepare("SELECT email FROM admin_users WHERE active=1 AND role='super' AND email IS NOT NULL").all()).results;
  const team = ownerEmails(env).concat(rows.map((r) => cleanEmail(r.email))).filter((e) => EMAIL_RE.test(e));
  if (team.length) return [...new Set(team)];
  const shop = cleanEmail(settings.contactEmail);
  return EMAIL_RE.test(shop) ? [shop] : [];
}

export async function alertStaff(env, subject, body) {
  const settings = await getSettings(env.DB);
  for (const to of await staffRecipients(env, settings)) await sendAutomation(env, "staff_payment", { to, subject, body });
}

const WHERE = "Admin → Payments";

/** Put an order in front of staff with a reason, and email them once about it. */
export async function flagForReview(env, order, reason) {
  await env.DB.prepare("UPDATE orders SET pay_review=? WHERE no=?").bind(String(reason).slice(0, 300), order.no).run();
  await alertStaff(env, `Payment to check: ${order.no}`,
    `${reason}\n\nOrder: ${order.no}\nCustomer: ${order.customer} (${order.phone})\nOrder total: ${fmtNaira(order.total)}\n\nPlease sign in to the admin and open ${WHERE} to deal with it.`);
}

// ---- What the shopper is sent --------------------------------------------------

const facts = (o, acct, due = amountDue(o)) =>
  [`Amount: ${fmtNaira(due)}`, ...bankLines(acct), `Reference / narration: ${o.no}`].join("\n");

export async function sendTransferDetails(env, no, origin) {
  const o = await readOrder(env.DB, no);
  if (!o || !o.email) return;
  const settings = await getSettings(env.DB);
  const acct = bankAccount(settings);
  const link = await payLink(env, settings, o, origin);
  const chat = o.pay === "WhatsApp";
  const by = dueLabel(o.pay_expires_at);
  await sendAutomation(env, "transfer_details", {
    to: o.email,
    subject: acct ? `Make your transfer to confirm order ${o.no}` : `Pay to confirm order ${o.no}`,
    body: [
      `Hi ${firstName(o)},`,
      `We've set your items aside, but your order isn't confirmed yet. ${acct ? `Please transfer ${fmtNaira(o.total)}` : `Please finish payment of ${fmtNaira(o.total)} with us on WhatsApp`} by ${by}.`,
      acct ? facts(o, acct) : "",
      chat && acct ? "You can also finish your order with us on WhatsApp." : "",
      acct ? `Once you've sent it, open your order and press "I have made this transfer" so we can check for it straight away.` : "",
      link ? `Open my order: ${link}` : "",
      `If we haven't heard from you by ${by}, the order is cancelled and the items go back on sale.`,
    ].filter(Boolean).join("\n\n"),
  });
}

/** Sent when staff confirm the money. False if there was no one to send it to. */
export async function sendConfirmed(env, o, earned) {
  if (!o.email) return false;
  return !!(await sendAutomation(env, "transfer_confirmed", {
    to: o.email,
    subject: `Payment received: order ${o.no} is confirmed`,
    body: [
      `Hi ${firstName(o)},`,
      `We've received your payment of ${fmtNaira(o.total)}, and order ${o.no} is confirmed. We're getting it ready now.`,
      earned ? `Your reward: ${earned.code}, ${earned.descr} on your next order${earned.expiresAt ? `, to use by ${earned.expiresAt}` : ""}.` : "",
      "Thank you for shopping with us.",
    ].filter(Boolean).join("\n\n"),
  }));
}

/** The deadline passed. Says how to tell us if the money was in fact sent. */
export async function sendExpired(env, order) {
  const o = await readOrder(env.DB, order.no);
  if (!o || !o.email) return;
  const settings = await getSettings(env.DB);
  const link = await payLink(env, settings, o);
  const card = isCard(o);
  await sendAutomation(env, "order_expired", {
    to: o.email,
    subject: `Order ${o.no} was cancelled`,
    body: [
      `Hi ${firstName(o)},`,
      card
        ? `Your payment for order ${o.no} (${fmtNaira(o.total)}) wasn't completed, so the order was cancelled and the items are back on sale.`
        : `We didn't receive a transfer for order ${o.no} (${fmtNaira(o.total)}) by the deadline, so the order was cancelled and the items are back on sale.`,
      card
        ? "If money left your account, don't pay again. Reply to this email with your order number and we'll sort it out."
        : `Already sent the money? Please don't send it again. Open your order and press "I have made this transfer", and we'll check for it.`,
      !card && link ? `I already paid: ${link}` : "",
      "Still want these? You're welcome to order again.",
    ].filter(Boolean).join("\n\n"),
  });
}

// ---- The claim -----------------------------------------------------------------

/**
 * "I have made this transfer." The conditional UPDATE means a double tap, or
 * the same page open on two phones, is one claim and one set of emails.
 *
 * A cancelled order may still claim: the money can have been sent a minute
 * after the deadline, and saying so must reach a person.
 */
export async function claimTransfer(env, order, { name } = {}) {
  if (order.pay_status === "paid") return { ok: true, already: true };
  if (isCard(order)) return { error: "This order is being paid by card.", status: 400 };
  const payer = String(name || "").replace(/\s+/g, " ").trim().slice(0, 80) || order.customer;
  const db = env.DB;
  const r = await db.prepare(
    `UPDATE orders SET claimed_at=datetime('now'), claim_name=?, claim_nudged_at=NULL, pay_expires_at=NULL
      WHERE no=? AND claimed_at IS NULL AND pay_status<>'paid'`
  ).bind(payer, order.no).run();
  if (!r.meta.changes) return { ok: true, already: true };

  const due = amountDue(order);
  await db.batch([
    db.prepare("INSERT INTO payments (order_no, reference, amount, currency, status, channel, source, detail) VALUES (?, '', ?, 'NGN', 'claimed', 'transfer', 'shopper', ?)")
      .bind(order.no, due * 100, `says they transferred, from ${payer}`),
    db.prepare("UPDATE order_events SET step='Transfer sent', detail='We''re checking our account for it', at=? WHERE order_no=? AND step IN ('Awaiting payment','Transfer not found')")
      .bind(displayTime(), order.no),
  ]);
  const late = order.status === "Cancelled";
  await alertStaff(env, `Transfer to confirm: ${fmtNaira(due)} for ${order.no}`, [
    `${order.customer} says they have transferred ${fmtNaira(due)} for order ${order.no}. Please check the bank account and confirm it as soon as you can.`,
    [`Amount: ${fmtNaira(due)}`, `Sent from: ${payer}`, `Reference: ${order.no}`, `Customer: ${order.customer}, ${order.phone}`].join("\n"),
    late ? "This order was already cancelled when they told us. If the money is there, confirming it brings the order back." : "",
    `To confirm it, sign in to the admin and open ${WHERE}. Only confirm once you can see the money in the account.`,
  ].filter(Boolean).join("\n\n"));
  if (order.email) {
    await sendAutomation(env, "transfer_claimed", {
      to: order.email,
      subject: `We're checking for your transfer: ${order.no}`,
      body: `Hi ${firstName(order)},\n\nThank you. You told us you've transferred ${fmtNaira(due)} for order ${order.no}. We're checking our account now and will email you as soon as it's confirmed.\n\nThere's nothing else you need to do, and please don't send it again.`,
    });
  }
  return { ok: true };
}

/**
 * Staff looked, and it isn't there (`received` empty) or it is short
 * (`received` is what did arrive). The shopper is told, and gets a new deadline.
 */
export async function transferNotFound(env, order, { received = 0, by }) {
  const db = env.DB;
  const got = Math.round(Number(received) || 0);
  if (got < 0) return { error: "Enter the amount that arrived." };
  if (got >= amountDue(order)) return { error: "That covers the whole amount, so confirm the payment instead." };
  const now = (order.pay_received || 0) + got;
  const left = order.total - now;
  const open = order.status !== "Cancelled";
  const r = await db.prepare(
    `UPDATE orders SET claimed_at=NULL, claim_rejected_at=datetime('now'), pay_received=?, pay_reminded=1,
            pay_expires_at=CASE WHEN ? THEN datetime('now', ?) ELSE NULL END
      WHERE no=? AND pay_status<>'paid' AND pay_received=?`
  ).bind(now, open ? 1 : 0, `+${RECHECK_HOURS} hours`, order.no, order.pay_received || 0).run();
  if (!r.meta.changes) return { error: "Someone else has just dealt with this order. Refresh the page." };
  await db.batch([
    db.prepare("INSERT INTO payments (order_no, reference, amount, currency, status, channel, source, detail) VALUES (?, '', ?, 'NGN', ?, 'transfer', ?, ?)")
      .bind(order.no, got * 100, got ? "part_paid" : "not_found", `manual:${by}`, got ? `${fmtNaira(got)} arrived, ${fmtNaira(left)} still due` : "looked, and it wasn't in the account"),
    db.prepare("UPDATE order_events SET step=?, detail=?, at=? WHERE order_no=? AND step IN ('Transfer sent','Awaiting payment')")
      .bind(got ? "Awaiting payment" : "Transfer not found", got ? `${fmtNaira(now)} received, ${fmtNaira(left)} to go` : "We couldn't find it in our account yet", displayTime(), order.no),
  ]);
  // Money in hand for an order that no longer exists has to go somewhere.
  if (got && !open) await db.prepare("UPDATE orders SET pay_review=? WHERE no=?").bind(`${fmtNaira(got)} arrived for a cancelled order. Refund it, or bring the order back.`, order.no).run();

  const o = await readOrder(db, order.no);
  if (o.email) {
    const settings = await getSettings(db);
    const acct = bankAccount(settings);
    const link = await payLink(env, settings, o);
    const by2 = dueLabel(o.pay_expires_at);
    await sendAutomation(env, "transfer_missing", {
      to: o.email,
      subject: got ? `${fmtNaira(left)} left to pay on order ${o.no}` : `We haven't found your transfer for ${o.no} yet`,
      body: [
        `Hi ${firstName(o)},`,
        got
          ? `We've received ${fmtNaira(got)} towards order ${o.no}. The total is ${fmtNaira(o.total)}, so ${fmtNaira(left)} is still to pay${open ? ` by ${by2}` : ""}.`
          : `We checked our account and couldn't find ${fmtNaira(left)} for order ${o.no}. Transfers can take a while to arrive, so please check with your bank that it went through and wasn't returned.`,
        acct ? facts(o, acct, left) : "",
        got
          ? `When you've sent the rest, open your order and press "I have made this transfer".`
          : `If it went through, reply to this email with your receipt, or open your order and press "I have made this transfer" again and we'll take another look.${open ? ` We'll keep your order until ${by2}.` : ""}`,
        link ? `Open my order: ${link}` : "",
      ].filter(Boolean).join("\n\n"),
    });
  }
  return { ok: true, received: now, due: left };
}

// ---- The clock (cron) ------------------------------------------------------------

/** One reminder with a day to go, another with three hours to go. */
export async function remindUnpaid(env) {
  const db = env.DB;
  const rows = (await db.prepare(
    `SELECT *, CASE WHEN pay_expires_at <= datetime('now','+3 hours') THEN 2 ELSE 1 END AS stage
       FROM orders
      WHERE pay_status='pending' AND status='Processing' AND claimed_at IS NULL
        AND pay NOT IN ('Card (Squad)','Paystack') AND email LIKE '%@%'
        AND pay_expires_at > datetime('now') AND pay_expires_at <= datetime('now','+24 hours')
        AND pay_reminded < CASE WHEN pay_expires_at <= datetime('now','+3 hours') THEN 2 ELSE 1 END
      LIMIT 50`
  ).all()).results;
  const settings = rows.length ? await getSettings(db) : {};
  const acct = bankAccount(settings);
  let sent = 0;
  for (const o of rows) {
    const mine = await db.prepare("UPDATE orders SET pay_reminded=? WHERE no=? AND pay_reminded<? AND claimed_at IS NULL AND pay_status='pending'")
      .bind(o.stage, o.no, o.stage).run();
    if (!mine.meta.changes) continue;
    const by = dueLabel(o.pay_expires_at);
    const link = await payLink(env, settings, o);
    await sendAutomation(env, "transfer_reminder", {
      to: o.email,
      subject: o.stage === 2 ? `Last reminder: pay for order ${o.no} by ${by}` : `Reminder: your transfer for ${o.no} is due ${by}`,
      body: [
        `Hi ${firstName(o)},`,
        `Your order isn't confirmed yet. Please pay ${fmtNaira(amountDue(o))} by ${by} to keep it.`,
        acct ? facts(o, acct) : "",
        `Already sent it? Open your order and press "I have made this transfer" so we know to look for it.`,
        link ? `Open my order: ${link}` : "",
      ].filter(Boolean).join("\n\n"),
    });
    sent++;
  }
  return { reminded: sent };
}

/** Chase staff about anything still waiting on them. One email, all of it. */
export async function nudgeStaff(env, now = new Date()) {
  const hour = (now.getUTCHours() + 1) % 24; // Lagos is UTC+1 all year
  if (hour < 8 || hour >= 20) return { nudged: 0 };
  const db = env.DB;
  const rows = (await db.prepare(
    `SELECT * FROM orders
      WHERE claimed_at IS NOT NULL AND pay_status<>'paid'
        AND ((claim_nudged_at IS NULL AND claimed_at <= datetime('now', ?)) OR claim_nudged_at <= datetime('now', ?))
      ORDER BY claimed_at LIMIT 50`
  ).bind(`-${FIRST_NUDGE_HOURS} hours`, `-${NUDGE_HOURS} hours`).all()).results;
  if (!rows.length) return { nudged: 0 };
  await db.batch(rows.map((o) => db.prepare("UPDATE orders SET claim_nudged_at=datetime('now') WHERE no=?").bind(o.no)));
  const one = rows.length === 1;
  await alertStaff(env, one ? `Still waiting: confirm ${fmtNaira(amountDue(rows[0]))} for ${rows[0].no}` : `Still waiting: ${rows.length} transfers to confirm`, [
    `${one ? "This customer says they have" : "These customers say they have"} paid, and nobody has confirmed it yet.`,
    rows.map((o) => `${o.no}: ${fmtNaira(amountDue(o))} from ${o.claim_name || o.customer}, told us ${dueLabel(o.claimed_at)}`).join("\n"),
    `Please check the bank account, then sign in to the admin and open ${WHERE}. If the money isn't there, choose "Not received" so the customer is told.`,
  ].join("\n\n"));
  return { nudged: rows.length };
}

// ---- What staff see ---------------------------------------------------------------

/** Everything about unpaid money, for Admin → Payments. `scope` is one store or null. */
export async function paymentQueue(env, scope) {
  const db = env.DB;
  const mine = scope ? "AND (fulfilled_from = ?1 OR no IN (SELECT order_no FROM order_shipments WHERE location_id = ?1))" : "";
  const row = (o) => ({
    no: o.no, customer: o.customer, phone: o.phone, email: o.email, pay: o.pay, card: isCard(o), status: o.status, paid: o.pay_status === "paid",
    total: o.total, received: o.pay_received || 0, due: amountDue(o),
    placed: dueLabel(o.placed_at), claimed: dueLabel(o.claimed_at), claimedAt: o.claimed_at ? asDate(o.claimed_at).toISOString() : "", from: o.claim_name || "",
    deadline: dueLabel(o.pay_expires_at), notFound: !!o.claim_rejected_at, review: o.pay_review || "",
    paidAt: dueLabel(o.paid_at), paidBy: o.paid_by || "", token: o.pay_status === "paid" ? "" : o.pay_token || "",
  });
  const list = async (where, order) => {
    const st = db.prepare(`SELECT * FROM orders WHERE seeded=0 AND (${where}) ${mine} ORDER BY ${order} LIMIT 100`);
    return (await (scope ? st.bind(scope) : st).all()).results.map(row);
  };
  const gone = "('In transit','Delivered','Collected')";
  const [toConfirm, review, awaiting, sentUnpaid, confirmed] = await Promise.all([
    list("claimed_at IS NOT NULL AND pay_status<>'paid'", "claimed_at"),
    list("pay_review IS NOT NULL AND pay_review<>'' AND (claimed_at IS NULL OR pay_status='paid')", "placed_at DESC"),
    list(`pay_status IN ('pending','failed','expired') AND claimed_at IS NULL AND COALESCE(pay_review,'')='' AND status NOT IN ('Cancelled','In transit','Delivered','Collected')`, "pay_expires_at IS NULL, pay_expires_at"),
    list(`pay_status<>'paid' AND claimed_at IS NULL AND COALESCE(pay_review,'')='' AND status IN ${gone} AND placed_at >= datetime('now','-90 days')`, "placed_at DESC"),
    list("pay_status='paid' AND paid_by IS NOT NULL AND paid_at >= datetime('now','-30 days')", "paid_at DESC"),
  ]);
  return { toConfirm, review, awaiting, sentUnpaid, confirmed };
}
