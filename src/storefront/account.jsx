// Storefront customer account — sign in / create account (optional, guest-first)
// and, once signed in, a dashboard: orders, addresses, wishlist, profile.
import React, { useState } from "react";
import { GildedRule, Badge, Button, Input } from "../ds/components.jsx";
import { ProductCard } from "./product-card.jsx";

const PAD = "clamp(16px, 4vw, 40px)";
const card = { background: "var(--surface-card)", border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-lg)", padding: 24 };

// Choosing a new password, reached from the link in the reset email. The token
// is in the URL, so this screen replaces the sign-in form entirely rather than
// sitting inside it — someone arriving here is not deciding whether to log in.
function ResetForm({ ctx, token }) {
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (password.length < 8) { setErr("Password must be at least 8 characters."); return; }
    setBusy(true); setErr("");
    try { await ctx.custResetPassword(token, password); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <main style={{ maxWidth: 460, margin: "0 auto", padding: `clamp(40px, 6vw, 72px) ${PAD}` }}>
      <h1 style={{ fontFamily: "var(--font-display)", fontSize: "clamp(26px, 4vw, 36px)", color: "var(--text-strong)", margin: "0 0 22px" }}>New password</h1>
      <div style={{ ...card, display: "flex", flexDirection: "column", gap: 14 }}>
        <Input label="New password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submit()} hint="At least 8 characters" />
        {err && <div style={{ fontSize: 12.5, color: "#c0587a" }}>{err}</div>}
        <Button variant="gold" block disabled={busy} onClick={submit}>{busy ? "Saving…" : "Save"}</Button>
        <button onClick={() => ctx.nav("account")} style={{ background: "none", border: "none", cursor: "pointer", fontFamily: "var(--font-sans)", fontSize: 13, color: "var(--mr-purple-700)" }}>Back to sign in</button>
      </div>
    </main>
  );
}

function AuthForm({ ctx }) {
  const [mode, setMode] = useState("login"); // login | register | forgot
  const [f, setF] = useState({ email: "", password: "", name: "", phone: "", marketingOptIn: true });
  const [err, setErr] = useState("");
  const [sent, setSent] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    if (e) e.preventDefault();
    setBusy(true); setErr(""); setSent("");
    try {
      if (mode === "register") await ctx.custRegister({ email: f.email, password: f.password, name: f.name, phone: f.phone, city: ctx.city, marketingOptIn: f.marketingOptIn });
      else if (mode === "forgot") setSent(await ctx.custForgotPassword(f.email));
      else await ctx.custLogin(f.email, f.password);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <main style={{ maxWidth: 460, margin: "0 auto", padding: `clamp(28px, 5vw, 56px) ${PAD}` }}>
      <h1 style={{ fontFamily: "var(--font-display)", fontSize: "clamp(28px, 4vw, 36px)", color: "var(--text-strong)", margin: "0 0 20px" }}>{mode === "register" ? "Create account" : mode === "forgot" ? "Reset password" : "Sign in"}</h1>
      <div style={card}>
        <div style={{ display: "flex", gap: 8, marginBottom: 18 }}>
          {["login", "register"].map((m) => (
            <button key={m} onClick={() => { setMode(m); setErr(""); }} style={{ flex: 1, cursor: "pointer", fontFamily: "var(--font-sans)", fontSize: 13, fontWeight: 500, padding: "9px 14px", borderRadius: "var(--radius-pill)", border: `1px solid ${mode === m ? "var(--mr-purple-900)" : "var(--border-hairline)"}`, background: mode === m ? "var(--mr-purple-900)" : "var(--surface-card)", color: mode === m ? "var(--mr-cream)" : "var(--mr-purple-800)" }}>
              {m === "register" ? "Create account" : "Sign in"}
            </button>
          ))}
        </div>
        <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {mode === "register" && <Input label="Full name" autoComplete="name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />}
          <Input label="Email" type="email" autoComplete="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          {mode === "register" && <Input label="Phone" type="tel" autoComplete="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />}
          {mode !== "forgot" && (
            <Input label="Password" type="password" autoComplete={mode === "register" ? "new-password" : "current-password"} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} hint={mode === "register" ? "At least 8 characters" : undefined} />
          )}
          {mode === "login" && (
            <button type="button" onClick={() => { setMode("forgot"); setErr(""); setSent(""); }} style={{ alignSelf: "flex-start", background: "none", border: "none", cursor: "pointer", fontFamily: "var(--font-sans)", fontSize: 12.5, color: "var(--mr-purple-700)", padding: 0 }}>
              Forgot password?
            </button>
          )}
          {sent && <div style={{ fontSize: 12.5, color: "#3f6b45" }}>{sent}</div>}
          {mode === "register" && (
            <label style={{ display: "flex", gap: 10, alignItems: "flex-start", fontSize: 12.5, color: "var(--text-body)", cursor: "pointer" }}>
              <input type="checkbox" checked={f.marketingOptIn} onChange={(e) => setF({ ...f, marketingOptIn: e.target.checked })} style={{ accentColor: "var(--mr-purple-800)", marginTop: 2 }} />
              Email me offers
            </label>
          )}
          {err && <div style={{ fontSize: 12.5, color: "#c0587a" }}>{err}</div>}
          <Button type="submit" variant="gold" block disabled={busy}>{busy ? "Please wait…" : mode === "register" ? "Create account" : mode === "forgot" ? "Send reset link" : "Sign in"}</Button>
          {mode === "forgot" && (
            <button type="button" onClick={() => { setMode("login"); setErr(""); setSent(""); }} style={{ background: "none", border: "none", cursor: "pointer", fontFamily: "var(--font-sans)", fontSize: 13, color: "var(--mr-purple-700)" }}>Back to sign in</button>
          )}
        </form>
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, marginTop: 18, fontSize: 13 }}>
        <button onClick={() => ctx.nav("shop")} style={{ background: "none", border: "none", cursor: "pointer", fontFamily: "var(--font-sans)", fontSize: 13, color: "var(--mr-purple-700)", padding: 0 }}>Continue as guest</button>
        <a href="/admin/" style={{ color: "var(--text-muted)" }}>Staff sign in</a>
      </div>
    </main>
  );
}

const note = { background: "var(--mr-sand, #f4ece1)", color: "var(--text-body)", borderRadius: "var(--radius-md)", padding: "12px 16px", fontSize: 13.5, lineHeight: 1.55, marginBottom: 22 };

// Until the email is confirmed, past orders and reward codes stay off the
// account — the note says why and sends the link again.
function VerifyNote({ ctx }) {
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  if (ctx.cust.emailVerified) {
    return ctx.verifyMsg ? <div role="status" style={{ ...note, background: "#e4efe4", color: "#2f5a36" }}>{ctx.verifyMsg}</div> : null;
  }
  const resend = async () => {
    setBusy(true);
    try { setMsg(await ctx.resendVerify()); } catch (e) { setMsg(e.message); } finally { setBusy(false); }
  };
  return (
    <div role="status" style={note}>
      {ctx.verifyMsg && <div style={{ marginBottom: 6 }}>{ctx.verifyMsg}</div>}
      <div>Confirm your email to see your past orders and rewards here — we sent a link to <strong>{ctx.cust.email}</strong>.</div>
      <button type="button" onClick={resend} disabled={busy} style={{ marginTop: 8, background: "none", border: "none", padding: 0, cursor: "pointer", color: "var(--mr-purple-700)", textDecoration: "underline", fontFamily: "var(--font-sans)", fontSize: 13 }}>
        {busy ? "Sending…" : "Send the link again"}
      </button>
      {msg && <div style={{ marginTop: 6 }}>{msg}</div>}
    </div>
  );
}

function Dashboard({ ctx }) {
  const { cust, custData } = ctx;
  const [profile, setProfile] = useState({ name: cust.name || "", phone: cust.phone || "", marketingOptIn: !!cust.marketingOptIn });
  const [savedMsg, setSavedMsg] = useState("");
  const [addr, setAddr] = useState({ label: "Home", address: "", city: ctx.city });
  // Filtered after `card`, not before: a saved product whose last variation was
  // withdrawn yields no card, and must drop out rather than render an empty one.
  const wishlistCards = ctx.wishlist.map((id) => ctx.products.find((p) => p.id === id)).filter(Boolean).map(ctx.card).filter(Boolean);
  const saveProfile = async () => { await ctx.updateProfile(profile); setSavedMsg("Saved."); setTimeout(() => setSavedMsg(""), 2000); };
  // The gift's qualifying spend, when the house has set one (Admin → Rewards).
  const perkMin = parseInt(((ctx.D && ctx.D.settings) || {}).signupPerkMinSpend, 10) || 0;
  const statusTone = (s) => ({ "In transit": "neutral", "Ready for pickup": "gold", Delivered: "success", Collected: "success" }[s] || "neutral");
  return (
    <main style={{ maxWidth: 1100, margin: "0 auto", padding: `clamp(28px, 4vw, 48px) ${PAD}` }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
        <h1 style={{ fontFamily: "var(--font-display)", fontSize: "clamp(28px, 4vw, 40px)", color: "var(--text-strong)", margin: 0 }}>Hello, {(cust.name || "there").split(" ")[0]}</h1>
        <button onClick={ctx.custLogout} style={{ background: "none", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-pill)", padding: "8px 16px", fontFamily: "var(--font-sans)", fontSize: 13, color: "var(--mr-purple-800)", cursor: "pointer" }}>Sign out</button>
      </div>
      <GildedRule style={{ margin: "20px 0 28px" }} />
      <VerifyNote ctx={ctx} />

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(320px, 100%), 1fr))", gap: 20, alignItems: "start" }}>
        <div style={card}>
          <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-strong)", marginBottom: 14 }}>Your orders</div>
          {custData.orders.length === 0 ? (
            <p style={{ fontSize: 13.5, color: "var(--text-muted)", margin: 0 }}>No orders yet.</p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {custData.orders.map((o) => (
                <div key={o.no} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, paddingBottom: 12, borderBottom: "1px solid var(--border-hairline)" }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13.5, color: "var(--mr-purple-900)" }}>{o.no}</div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{o.placed} · {o.totalLabel}{!o.paid ? " · awaiting payment" : ""}</div>
                  </div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <Badge tone={statusTone(o.status)}>{o.status}</Badge>
                    <button onClick={() => { ctx.setTrack((t) => ({ ...t, no: o.no, contact: cust.email, err: "" })); ctx.nav("track"); setTimeout(ctx.doTrack, 60); }} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, color: "var(--mr-purple-700)", fontFamily: "var(--font-sans)" }}>Track</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          {/* The sign-up gift: two free perfumes, waiting for the next order or
              already packed with one (worker/signup.js). */}
          {custData.perk && (
            <div style={{ ...card, background: custData.perk.used ? "var(--surface-card)" : "var(--mr-gold-200)", borderColor: custData.perk.used ? "var(--border-hairline)" : "var(--mr-gold-400)" }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-strong)", marginBottom: 6 }}>Your sign-up gift</div>
              <div style={{ fontSize: 13.5, lineHeight: 1.55, color: "var(--text-body)" }}>
                {custData.perk.used
                  ? <>Your {custData.perk.perk} came with order <strong style={{ fontWeight: 600 }}>{custData.perk.orderNo}</strong>.</>
                  : <><strong style={{ fontWeight: 600 }}>{custData.perk.perk.charAt(0).toUpperCase() + custData.perk.perk.slice(1)}</strong> will be added to your next order{perkMin > 0 ? <> of {ctx.fmt ? ctx.fmt(perkMin) : `₦${perkMin.toLocaleString("en-US")}`} or more</> : null} automatically.</>}
              </div>
            </div>
          )}
          {/* Reward codes. Matched on the email and phone this account carries,
              so a code earned as a guest is here the moment that guest
              registers with the same address. */}
          {(custData.rewards || []).length > 0 && (
            <div style={card}>
              <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-strong)", marginBottom: 14 }}>Your rewards</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {custData.rewards.map((r) => (
                  <div key={r.code} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "11px 14px", borderRadius: "var(--radius-md)", border: `1px solid ${r.usable ? "var(--mr-gold-400)" : "var(--border-hairline)"}`, background: r.usable ? "var(--mr-gold-200)" : "var(--surface-sunken)", opacity: r.usable ? 1 : 0.7 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontFamily: "var(--font-condensed)", fontSize: 15, letterSpacing: "0.06em", color: "var(--mr-purple-900)", wordBreak: "break-all" }}>{r.code}</div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                        {r.desc}
                        {r.usable && r.expiresAt ? ` · use by ${r.expiresAt}` : ""}
                        {r.minSpend > 0 && r.usable ? ` · over ${ctx.fmt(r.minSpend)}` : ""}
                      </div>
                    </div>
                    <Badge tone={r.usable ? "gold" : "neutral"}>
                      {r.status === "Redeemed" ? "Used" : r.status === "Void" ? "Void" : r.expired ? "Expired" : "Ready"}
                    </Badge>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div style={card}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-strong)", marginBottom: 14 }}>Your details</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <Input label="Name" value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} />
              <Input label="Phone" value={profile.phone} onChange={(e) => setProfile({ ...profile, phone: e.target.value })} />
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>{cust.email}</div>
              <label style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 12.5, color: "var(--text-body)", cursor: "pointer" }}>
                <input type="checkbox" checked={profile.marketingOptIn} onChange={(e) => setProfile({ ...profile, marketingOptIn: e.target.checked })} style={{ accentColor: "var(--mr-purple-800)" }} />
                Offers & early access
              </label>
              <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
                <Button variant="secondary" size="sm" onClick={saveProfile}>Save</Button>
                {savedMsg && <span style={{ fontSize: 12.5, color: "#3f6b45" }}>{savedMsg}</span>}
              </div>
            </div>
          </div>

          <div style={card}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-strong)", marginBottom: 14 }}>Saved addresses</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 14 }}>
              {custData.addresses.length === 0 && <div style={{ fontSize: 13, color: "var(--text-muted)" }}>No saved addresses yet.</div>}
              {custData.addresses.map((a) => (
                <div key={a.id} style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 13, alignItems: "flex-start" }}>
                  <div><strong style={{ color: "var(--text-strong)" }}>{a.label}</strong>{a.is_default ? " · default" : ""}<br /><span style={{ color: "var(--text-muted)" }}>{a.address}{a.city ? ", " + a.city : ""}</span></div>
                  <button onClick={() => ctx.removeAddress(a.id)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, color: "var(--text-muted)", textDecoration: "underline" }}>Remove</button>
                </div>
              ))}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <Input label="Add an address" value={addr.address} onChange={(e) => setAddr({ ...addr, address: e.target.value })} placeholder="House, street, area" />
              <Button variant="secondary" size="sm" onClick={async () => { if (addr.address.trim()) { await ctx.addAddress(addr); setAddr({ label: "Home", address: "", city: ctx.city }); } }}>Save address</Button>
            </div>
          </div>
        </div>
      </div>

      <section style={{ marginTop: 32 }}>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, marginBottom: 14 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-strong)" }}>Your wishlist</div>
          {wishlistCards.length > 3 && (
            <button onClick={() => ctx.nav("wishlist")} style={{ background: "none", border: "none", cursor: "pointer", fontFamily: "var(--font-sans)", fontSize: 13, fontWeight: 500, color: "var(--mr-orchid-600)", padding: 0 }}>
              See all ({wishlistCards.length})
            </button>
          )}
        </div>
        {wishlistCards.length === 0 ? (
          <p style={{ fontSize: 13.5, color: "var(--text-muted)" }}>Nothing saved yet.</p>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(240px, 100%), 1fr))", gap: 20 }}>
            {wishlistCards.map((p) => <ProductCard key={p.id} p={p} />)}
          </div>
        )}
      </section>
    </main>
  );
}

export function AccountPage({ ctx }) {
  // A reset link lands on /account?reset=<token>. It outranks everything: a
  // customer who followed it may well already have a stale session open.
  if (ctx.resetToken) return <ResetForm ctx={ctx} token={ctx.resetToken} />;
  return ctx.cust ? <Dashboard ctx={ctx} /> : <AuthForm ctx={ctx} />;
}
