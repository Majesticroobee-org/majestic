// Admin — Payments: the money only a person can confirm.
//
// A bank transfer leaves no trace this app can see, so everything here is a
// list of orders waiting on somebody to look at the bank account. The rules are
// the server's (worker/transfers.js); this page's job is that nothing waits
// unseen, and that confirming the wrong thing is hard.
import React, { useEffect, useState } from "react";
import { api } from "../lib/api.js";
import { waNumber, bankLines } from "../lib/bank.js";
import { Button, Input } from "../ds/components.jsx";
import { fmtN, statusBadge } from "./App.jsx";

const card = { background: "var(--surface-card)", border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-lg)", boxShadow: "var(--shadow-sm)" };
const muted = { fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.6 };
const BAD = "#a03d61";

function Pill({ tone, children }) {
  const b = statusBadge(tone);
  return <span style={{ fontSize: 11.5, fontWeight: 500, padding: "3px 10px", borderRadius: "var(--radius-pill)", background: b.bg, color: b.fg, whiteSpace: "nowrap" }}>{children}</span>;
}

const waited = (iso) => {
  const mins = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return mins < 2 ? "just now" : `${mins} minutes ago`;
  const h = Math.floor(mins / 60);
  return h < 48 ? `${h} hour${h === 1 ? "" : "s"} ago` : `${Math.floor(h / 24)} days ago`;
};

// Who it is, what they owe, and the way to reach them.
function Who({ o, children }) {
  return (
    <div style={{ minWidth: 0, flex: "1 1 260px" }}>
      <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
        <span style={{ fontFamily: "var(--font-display)", fontSize: 21, color: "var(--text-strong)" }}>{fmtN(o.paid ? o.total : o.due)}</span>
        <span style={{ fontSize: 13, fontWeight: 600, color: "var(--mr-purple-800)" }}>{o.no}</span>
        {o.received > 0 && !o.paid && <Pill tone="warn">{fmtN(o.received)} of {fmtN(o.total)} already in</Pill>}
        {o.status === "Cancelled" && <Pill tone="bad">Order cancelled</Pill>}
      </div>
      <div style={{ fontSize: 13, color: "var(--text-body)", marginTop: 4 }}>{o.customer} · {o.phone}</div>
      <div style={{ ...muted, marginTop: 2 }}>{children}</div>
    </div>
  );
}

const messageLink = (o, text) => `https://wa.me/${waNumber(o.phone)}?text=${encodeURIComponent(text)}`;
const linkStyle = { fontSize: 13, color: "var(--mr-purple-700)", display: "inline-flex", alignItems: "center", minHeight: 36 };

/**
 * One order's money, and the two honest answers to "did it arrive?".
 *
 * The amount is typed, not ticked: reading it off the bank statement is what
 * catches the wrong row, a transfer that is short, and a reflex click.
 */
function Settle({ o, ctx, reload, startOpen }) {
  const [mode, setMode] = useState(startOpen ? "confirm" : "");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const digits = amount.replace(/\D/g, "");
  const n = Number(digits || 0);
  const go = (path, body, done) => async () => {
    setBusy(true); setErr("");
    try {
      const r = await api.post(`/api/admin/orders/${encodeURIComponent(o.no)}/${path}`, body, ctx.token);
      ctx.flash(typeof done === "function" ? done(r) : done);
      reload();
    } catch (e) { ctx.authFail(e); setErr(e.message); setBusy(false); }
  };
  const swap = (m) => { setMode(m); setErr(""); setAmount(""); };
  const field = (label) => (
    <Input id={`amt-${o.no}`} label={label} inputMode="numeric" autoComplete="off" value={digits ? "₦" + n.toLocaleString("en-US") : ""}
      onChange={(e) => { setAmount(e.target.value); setErr(""); }} placeholder="₦0" style={{ maxWidth: 320 }} />
  );
  if (!mode) return <Button variant="secondary" size="sm" onClick={() => swap("confirm")}>Money has arrived</Button>;
  return (
    <div style={{ flex: "1 1 300px", display: "flex", flexDirection: "column", gap: 10 }}>
      {mode === "confirm" && (
        <>
          {field("Amount you can see in the bank account")}
          {n > 0 && n < o.due && (
            <div style={{ fontSize: 12.5, lineHeight: 1.6, color: BAD }}>
              That&apos;s {fmtN(o.due - n)} short.{" "}
              <button type="button" onClick={() => { setMode("part"); setErr(""); }} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", font: "inherit", color: "var(--mr-purple-700)", textDecoration: "underline" }}>Record it as part of the payment</button>
            </div>
          )}
          {n > o.due && <div style={{ fontSize: 12.5, color: "var(--mr-gold-600)" }}>That&apos;s {fmtN(n - o.due)} more than the {fmtN(o.due)} due. Check it&apos;s the right transfer.</div>}
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <Button variant="primary" size="sm" disabled={busy || n < o.due || !n}
              onClick={go("mark-paid", { amount: n }, (r) => r.already ? `${o.no} was already confirmed` : `${o.no} confirmed${r.revived ? " and brought back" : ""}`)}>
              {busy ? "Confirming…" : "Confirm payment"}
            </Button>
            {o.claimed && <Button variant="ghost" size="sm" disabled={busy} onClick={() => swap("missing")}>Not received</Button>}
            {!startOpen && <Button variant="ghost" size="sm" disabled={busy} onClick={() => swap("")}>Close</Button>}
          </div>
        </>
      )}
      {mode === "part" && (
        <>
          {field("Amount that arrived")}
          <div style={muted}>{o.email ? `We'll email ${o.customer} asking for the rest: ${fmtN(Math.max(0, o.due - n))}.` : "They left no email, so please message them about the rest."}</div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <Button variant="primary" size="sm" disabled={busy || !n || n >= o.due} onClick={go("not-received", { received: n }, `${fmtN(n)} recorded for ${o.no}`)}>{busy ? "Saving…" : "Record part payment"}</Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => swap("confirm")}>Back</Button>
          </div>
        </>
      )}
      {mode === "missing" && (
        <>
          <div style={{ fontSize: 13, lineHeight: 1.6, color: "var(--text-body)" }}>
            {o.email ? `We'll email ${o.customer} that we couldn't find it` : "They left no email, so please message them that you couldn't find it"}
            {o.status === "Cancelled" ? "." : ". They get another 24 hours, then the order is cancelled."}
          </div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <Button variant="primary" size="sm" disabled={busy} onClick={go("not-received", {}, o.email ? `${o.customer} has been told` : `${o.no} is waiting for payment again`)}>{busy ? "Saving…" : "It isn't there"}</Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setMode("part"); setAmount(""); }}>Part of it arrived</Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => swap("confirm")}>Back</Button>
          </div>
        </>
      )}
      {err && <div role="alert" style={{ fontSize: 12.5, color: BAD }}>{err}</div>}
    </div>
  );
}

// Something the app noticed and can't decide: a refund owed, a second payment,
// a card charge for the wrong amount.
function Review({ o, ctx, reload, canConfirm }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const act = (path, ask, done) => async () => {
    if (!window.confirm(ask)) return;
    setBusy(true); setErr("");
    try { await api.post(`/api/admin/orders/${encodeURIComponent(o.no)}/${path}`, {}, ctx.token); ctx.flash(done); reload(); }
    catch (e) { ctx.authFail(e); setErr(e.message); setBusy(false); }
  };
  return (
    <>
      <Who o={o}><span style={{ color: "var(--text-body)" }}>{o.review}</span></Who>
      {canConfirm && (
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          {o.card && !o.paid && <Button variant="secondary" size="sm" disabled={busy} onClick={act("mark-paid", `Accept this payment and confirm ${o.no}?`, `${o.no} confirmed`)}>Accept the payment</Button>}
          <Button variant={o.card && !o.paid ? "ghost" : "secondary"} size="sm" disabled={busy} onClick={act("review-done", `Mark ${o.no} as dealt with? It leaves this list.`, `${o.no} dealt with`)}>Dealt with</Button>
        </div>
      )}
      {err && <div role="alert" style={{ fontSize: 12.5, color: BAD, flexBasis: "100%" }}>{err}</div>}
    </>
  );
}

function Section({ title, note, rows, empty, children }) {
  if (!rows.length && !empty) return null;
  return (
    <section style={{ ...card, overflow: "hidden" }}>
      <div style={{ padding: "18px 22px" }}>
        <h2 style={{ fontSize: 15, fontWeight: 600, color: "var(--text-strong)", margin: 0 }}>{title}{rows.length > 0 && <span style={{ color: "var(--text-muted)", fontWeight: 400 }}> · {rows.length}</span>}</h2>
        {note && rows.length > 0 && <div style={{ ...muted, marginTop: 4 }}>{note}</div>}
        {!rows.length && <div style={{ ...muted, marginTop: 4 }}>{empty}</div>}
      </div>
      {rows.map((o) => (
        <div key={o.no} style={{ padding: "18px 22px", borderTop: "1px solid var(--border-hairline)", display: "flex", gap: 16, flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between" }}>
          {children(o)}
        </div>
      ))}
    </section>
  );
}

function Notice({ children }) {
  return <div role="status" style={{ ...card, padding: "14px 18px", fontSize: 13, lineHeight: 1.6, color: "var(--text-strong)", background: "var(--mr-gold-200)" }}>{children}</div>;
}

export function PaymentsPage({ ctx }) {
  const q = ctx.payQueue;
  const { loadPayQueue } = ctx;
  useEffect(() => { loadPayQueue(); }, [loadPayQueue]);
  if (!q) return <main style={{ padding: "26px 28px" }}><span style={muted}>Loading…</span></main>;
  const reload = () => { ctx.loadPayQueue(); ctx.loadOverview(); };
  const site = window.location.origin;
  const remind = (o) => `Hello ${o.customer.split(" ")[0]}, this is Majestic Roobee. Order ${o.no} is waiting for your payment of ${fmtN(o.due)}${o.deadline ? ` by ${o.deadline}` : ""}. You can see the details and tell us once you've paid here: ${site}/pay/${o.token}`;
  const settle = (o, startOpen) => q.canConfirm && !o.card && <Settle key={`${o.no}:${o.claimedAt}:${o.received}`} o={o} ctx={ctx} reload={reload} startOpen={startOpen} />;
  return (
    <main style={{ padding: "26px clamp(14px, 3vw, 28px) 48px", display: "flex", flexDirection: "column", gap: 16, maxWidth: 1040 }}>
      {!q.bank && <Notice>Bank transfer is switched off at checkout because no account has been added. {ctx.isSuper ? <button type="button" onClick={() => ctx.setPage("settings")} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", font: "inherit", color: "var(--mr-purple-700)", textDecoration: "underline" }}>Add it in Settings</button> : "An owner can add it in Settings."}</Notice>}
      {!q.alerts.on && <Notice>Email isn&apos;t connected, so nobody is told when a customer says they&apos;ve paid, and customers get no payment details or reminders. Check this page often until it is.</Notice>}
      {q.alerts.on && q.canConfirm && !q.alerts.to.length && <Notice>There&apos;s nobody to email when a customer says they&apos;ve paid. Add an address under Bank transfer in Settings.</Notice>}

      <Section title="To confirm" rows={q.toConfirm} empty="Nothing to confirm. When a customer says they've made a transfer, it appears here."
        note={q.canConfirm ? "These customers say they've paid. Find each one in the bank account before you confirm it." : "These customers say they've paid. An owner confirms them."}>
        {(o) => (
          <>
            <Who o={o}>
              <span style={{ display: "block", color: "var(--text-body)" }}>Sent from: <strong>{o.from || o.customer}</strong></span>
              {o.pay} · told us {waited(o.claimedAt)}
              <br /><a href={messageLink(o, `Hello ${o.customer.split(" ")[0]}, this is Majestic Roobee. We're checking your transfer for order ${o.no}. Could you send us your receipt, please?`)} target="_blank" rel="noopener noreferrer" style={linkStyle}>Ask for a receipt on WhatsApp</a>
            </Who>
            {settle(o, true)}
          </>
        )}
      </Section>

      <Section title="Needs a decision" rows={q.review}>{(o) => <Review key={o.no} o={o} ctx={ctx} reload={reload} canConfirm={q.canConfirm} />}</Section>

      <Section title="Sent out but not paid for" rows={q.sentUnpaid} note="These left the shop without a confirmed payment. Confirm each one you can find in the account.">
        {(o) => <><Who o={o}>{o.pay} · {o.status} · placed {o.placed}</Who>{settle(o)}</>}
      </Section>

      <Section title="Waiting for the customer to pay" rows={q.awaiting} empty="No unpaid orders."
        note="Unpaid orders are cancelled at their deadline and the stock goes back on sale.">
        {(o) => (
          <>
            <Who o={o}>
              {o.pay} · {o.deadline ? `due ${o.deadline}` : `no deadline, ${o.status.toLowerCase()}`}{o.notFound ? " · told we couldn't find it" : ""}
              {!o.card && o.token && <><br /><a href={messageLink(o, remind(o))} target="_blank" rel="noopener noreferrer" style={linkStyle}>Remind on WhatsApp</a></>}
            </Who>
            {settle(o)}
          </>
        )}
      </Section>

      <Section title="Confirmed in the last 30 days" rows={q.confirmed}>
        {(o) => <Who o={o}>{o.pay} · confirmed by {o.paidBy} · {o.paidAt}</Who>}
      </Section>

      {q.alerts.on && q.alerts.to.length > 0 && (
        <p style={{ ...muted, margin: 0 }}>Payments to confirm are emailed to {q.alerts.to.join(", ")}.{q.bank && !q.bank.text ? ` Customers pay into ${bankLines(q.bank).slice(0, 1).join("").replace("Bank: ", "")} ${q.bank.number}.` : ""}</p>
      )}
    </main>
  );
}
