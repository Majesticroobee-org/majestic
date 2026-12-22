// The payment page, /pay/<token>: where a bank-transfer or WhatsApp shopper
// lands after placing an order, and where the link in every payment email goes.
//
// It never says "confirmed" until the shop has seen the money. Before that it
// says what to pay, where, and by when; after "I have made this transfer" it
// says we're checking. The state is the server's (worker/transfers.js), so a
// refresh, another phone or a link opened two days later all show the truth.
import React, { useEffect, useRef, useState } from "react";
import { api } from "../lib/api.js";
import { waNumber } from "../lib/bank.js";
import { Button, Input } from "../ds/components.jsx";

const box = { background: "var(--surface-card)", border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-lg)", padding: "18px 20px" };
const quiet = { fontSize: 13.5, lineHeight: 1.6, color: "var(--text-muted)", margin: 0 };
const WARN = "#a03d61";

// "1 day 4 hours left" — whole units, because a ticking second hand is a
// pressure tactic and this is a bank transfer.
function timeLeft(iso, now) {
  const mins = Math.floor((new Date(iso).getTime() - now) / 60000);
  if (mins <= 0) return "";
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  const p = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (d) return `${p(d, "day")}${h ? ` ${p(h, "hour")}` : ""} left`;
  return h ? `${p(h, "hour")}${m ? ` ${p(m, "minute")}` : ""} left` : `${p(Math.max(1, m), "minute")} left`;
}

// One fact with its own copy button: these are typed into a bank app, and a
// mistyped digit sends the money to a stranger.
function CopyRow({ label, value, copy, big, first }) {
  const [done, setDone] = useState("");
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const go = async () => {
    try { await navigator.clipboard.writeText(copy || value); setDone("Copied"); }
    catch { setDone("Press and hold to copy"); }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setDone(""), 2200);
  };
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "12px 0", borderTop: first ? "none" : "1px solid var(--border-hairline)" }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>{label}</div>
        <div style={{ fontSize: big ? 22 : 15.5, fontWeight: 600, color: "var(--mr-purple-900)", marginTop: 2, overflowWrap: "anywhere", fontVariantNumeric: "tabular-nums" }}>{value}</div>
      </div>
      <button type="button" onClick={go} aria-label={`Copy ${label.toLowerCase()}`}
        style={{ flex: "none", minHeight: 44, minWidth: 72, padding: "0 14px", borderRadius: "var(--radius-pill)", border: "1px solid var(--border-strong)", background: "transparent", cursor: "pointer", fontFamily: "var(--font-sans)", fontSize: 13, color: "var(--mr-purple-800)" }}>
        <span aria-live="polite">{done || "Copy"}</span>
      </button>
    </div>
  );
}

const ICONS = {
  wait: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  done: <path d="m4 12 5 5L20 7" />,
  stop: <><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16v.01" /></>,
};
function Head({ icon, good, title, children }) {
  return (
    <div style={{ textAlign: "center", marginBottom: 22 }}>
      <span aria-hidden="true" style={{ width: 52, height: 52, borderRadius: "50%", background: good ? "#e4efe4" : "var(--mr-sand)", color: good ? "#3f6b45" : "var(--accent-gold-ink)", display: "inline-flex", alignItems: "center", justifyContent: "center", marginBottom: 14 }}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">{ICONS[icon]}</svg>
      </span>
      <h1 style={{ fontFamily: "var(--font-display)", fontSize: "clamp(25px, 4vw, 33px)", lineHeight: 1.2, color: "var(--text-strong)", margin: "0 0 10px", textWrap: "balance" }}>{title}</h1>
      <div style={{ fontSize: 15, lineHeight: 1.6, color: "var(--text-body)" }}>{children}</div>
    </div>
  );
}

export function PayPage({ ctx }) {
  const token = ctx.payToken;
  const placed = ctx.placed && ctx.placed.payToken === token ? ctx.placed : null;
  const [o, setO] = useState(null);
  const [err, setErr] = useState("");
  const [payer, setPayer] = useState(null); // null until they type; then theirs
  const [busy, setBusy] = useState("");
  const [now, setNow] = useState(Date.now());
  const path = `/api/pay/${encodeURIComponent(token || "")}`;

  // Asked again every 45 seconds while the page is in view and whenever the
  // shopper comes back from their bank app, so a confirmation shows by itself.
  const settled = !!o && o.state === "paid";
  useEffect(() => {
    if (settled) return;
    let live = true;
    const load = () => api.get(path)
      .then((r) => { if (live) { setO(r.order); setErr(""); } })
      .catch((e) => { if (live && (e.status === 404 || e.status === 429)) setErr(e.message); else if (live) setErr((x) => x || "We couldn't load your order. Check your connection."); });
    const tick = () => { setNow(Date.now()); if (document.visibilityState === "visible") load(); };
    load();
    const t = setInterval(tick, 45000);
    document.addEventListener("visibilitychange", tick);
    return () => { live = false; clearInterval(t); document.removeEventListener("visibilitychange", tick); };
  }, [path, settled]);

  const act = async (what, fn) => {
    setBusy(what); setErr("");
    try { await fn(); } catch (e) { setErr(e.message); } finally { setBusy(""); }
  };
  const claim = () => act("claim", async () => {
    const r = await api.post(`${path}/claim`, { name: payer === null ? o.payerName : payer });
    setO(r.order);
    window.scrollTo({ top: 0 });
  });
  const card = () => act("card", async () => {
    const r = await api.post(`${path}/card`, {});
    try { sessionStorage.setItem("mr-pending-order", JSON.stringify({ no: o.no, totalLabel: o.totalLabel, total: o.total, pay: "Card", payKey: "card", method: o.method, payToken: token, resumed: true, counted: o.payKey !== "card" })); } catch { /* private mode */ }
    window.location.href = r.payUrl;
  });

  const wrap = { maxWidth: 560, margin: "0 auto", padding: "clamp(28px, 5vw, 52px) clamp(16px, 4vw, 40px) 48px" };
  if (!o) {
    return (
      <main style={wrap} aria-busy={!err}>
        {err ? (
          <>
            <Head icon="stop" title="We couldn't open that order">{err}</Head>
            <div style={{ textAlign: "center" }}><Button variant="primary" onClick={() => ctx.nav("track")}>Find it with your order number</Button></div>
          </>
        ) : <div style={{ height: 360 }} />}
      </main>
    );
  }

  const phone = waNumber(ctx.settings.contactPhone);
  const chat = (text) => `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
  const wa = o.payKey === "whatsapp";
  const open = o.state === "awaiting";
  const left = open && o.dueAt ? timeLeft(o.dueAt, now) : "";
  const askToPay = open && o.payKey !== "card";
  const nameField = (
    <Input label="Name on the account you paid from" value={payer === null ? o.payerName : payer} onChange={(e) => setPayer(e.target.value)} maxLength={80}
      hint="So we can find your transfer quickly" />
  );
  const claimButton = <Button variant="gold" size="lg" block disabled={!!busy} onClick={claim}>{busy === "claim" ? "Telling us…" : "I have made this transfer"}</Button>;
  const help = phone && (
    <a href={chat(`Hello, I have a question about paying for order ${o.no}.`)} target="_blank" rel="noopener noreferrer" style={{ color: "var(--mr-purple-700)" }}>Ask us on WhatsApp</a>
  );

  return (
    <main style={wrap}>
      {o.state === "paid" && (
        <Head icon="done" good title="Payment received. Your order is confirmed.">
          Order <strong>{o.no}</strong> · {o.totalLabel}
        </Head>
      )}
      {o.state === "claimed" && (
        <Head icon="wait" title="Thank you. We're checking for your transfer.">
          Order <strong>{o.no}</strong> · {o.dueAmountLabel}. We&apos;ll confirm it as soon as we see the money, and this page will update. Please don&apos;t send it again.
        </Head>
      )}
      {o.state === "closed" && (
        <Head icon="stop" title="This order was cancelled">
          We didn&apos;t receive payment for order <strong>{o.no}</strong> ({o.totalLabel}) in time.
        </Head>
      )}
      {open && (
        <Head icon="wait" title={o.received ? `${o.dueAmountLabel} left to pay` : o.payKey === "card" ? "Your payment isn't complete" : wa && !o.bank ? "Finish your order on WhatsApp" : "Make your transfer to confirm your order"}>
          Order <strong>{o.no}</strong> isn&apos;t confirmed yet.
          {o.dueLabel && <> Pay by <strong style={{ color: "var(--mr-purple-900)" }}>{o.dueLabel}</strong>{left ? ` (${left})` : ""}.</>}
        </Head>
      )}

      {open && o.notFound && !o.received && (
        <div role="status" style={{ ...box, borderColor: WARN, marginBottom: 14, fontSize: 14, lineHeight: 1.6, color: "var(--text-strong)" }}>
          We checked and couldn&apos;t find your transfer. Ask your bank whether it went through or was returned. If it went through, press the button below again{phone ? " or send us your receipt on WhatsApp" : ""}.
        </div>
      )}
      {open && o.received > 0 && (
        <div role="status" style={{ ...box, marginBottom: 14, fontSize: 14, lineHeight: 1.6, color: "var(--text-strong)" }}>
          We&apos;ve received {o.receivedLabel} of {o.totalLabel}. Please send the remaining {o.dueAmountLabel}.
        </div>
      )}

      {askToPay && (o.bank ? (
        <section style={{ ...box, paddingTop: 6, paddingBottom: 6 }} aria-label="Account details">
          <CopyRow label="Amount to send" value={o.dueAmountLabel} copy={String(o.due)} big first />
          {o.bank.text
            ? <CopyRow label="Pay to" value={o.bank.text} />
            : <>
              <CopyRow label="Account number" value={o.bank.number} big />
              <CopyRow label="Bank" value={o.bank.bank} />
              <CopyRow label="Account name" value={o.bank.name} />
            </>}
          <CopyRow label="Use this as the narration or reference" value={o.no} />
        </section>
      ) : (
        <p style={{ ...quiet, textAlign: "center" }}>We&apos;ll share the payment details with you in the chat.</p>
      ))}

      {wa && open && phone && (
        <div style={{ marginTop: 14 }}>
          <Button variant={o.bank ? "secondary" : "gold"} size="lg" block
            onClick={() => window.open(chat(`Hello Majestic Roobee! I just placed order ${o.no} (${o.totalLabel}) and I'd like to complete it.`), "_blank", "noopener")}>
            Continue on WhatsApp
          </Button>
        </div>
      )}

      {askToPay && (
        <section style={{ ...box, marginTop: 14, display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-strong)" }}>Sent it? Let us know</div>
          {nameField}
          {claimButton}
          <p style={quiet}>We&apos;ll check our account and confirm your order. {o.emailed && "We've also emailed you these details."}</p>
        </section>
      )}

      {o.state === "closed" && o.payKey !== "card" && (
        <section style={{ ...box, display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-strong)" }}>Already sent the money?</div>
          <p style={quiet}>Please don&apos;t send it again. Tell us, and we&apos;ll look for it and bring your order back if we can.</p>
          {nameField}
          {claimButton}
        </section>
      )}
      {o.state === "closed" && o.payKey === "card" && (
        <p style={{ ...quiet, textAlign: "center" }}>If money left your account, don&apos;t pay again. {phone ? <>{help} with your order number and we&apos;ll sort it out.</> : "Contact us with your order number and we'll sort it out."}</p>
      )}

      {open && o.canCard && (
        <div style={{ marginTop: 14 }}>
          <Button variant={o.payKey === "card" ? "gold" : "ghost"} size={o.payKey === "card" ? "lg" : "md"} block disabled={!!busy} onClick={card}>
            {busy === "card" ? "Opening…" : o.payKey === "card" ? `Pay ${o.dueAmountLabel} now` : "Pay by card instead"}
          </Button>
          {o.payKey === "card" && <p style={{ ...quiet, textAlign: "center", marginTop: 12 }}>If money has already left your account, don&apos;t pay again. It can take a few minutes to reach us, and this page will update.</p>}
        </div>
      )}

      {err && <div role="alert" style={{ fontSize: 13.5, color: WARN, textAlign: "center", marginTop: 14 }}>{err}</div>}

      {placed && (placed.deliverTo || placed.eta) && o.state !== "closed" && (
        <div style={{ ...box, marginTop: 14, fontSize: 13.5, lineHeight: 1.7, color: "var(--text-body)" }}>
          {placed.deliverTo && <div>{placed.method === "Click & collect" ? "Collect from" : "Deliver to"}: {placed.deliverTo}</div>}
          {placed.eta && <div>{o.state === "paid" ? "Arrives" : "Once confirmed"}: {placed.eta}</div>}
        </div>
      )}
      {o.gift && o.state !== "closed" && <p style={{ ...quiet, textAlign: "center", marginTop: 14 }}>{o.gift.replace(/^Sign-up gift: /, "Your sign-up gift: ")}, included with this order.</p>}
      {placed && !ctx.cust && ctx.co.email && (o.state === "claimed" || o.state === "paid") && ctx.accountNudge}

      <div style={{ display: "flex", gap: 14, justifyContent: "center", alignItems: "center", flexWrap: "wrap", marginTop: 24, fontSize: 14 }}>
        {(o.state === "paid" || o.state === "closed") && <Button variant="primary" onClick={() => ctx.nav("shop")}>{o.state === "closed" ? "Shop again" : "Keep browsing"}</Button>}
        {o.state !== "paid" && !(wa && open) && o.payKey !== "card" && help}
      </div>
    </main>
  );
}
