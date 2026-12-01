// A stand-in for Squad's API (api-d.squadco.com), for exercising the checkout
// locally without touching a real gateway.
//
// It speaks the two endpoints the Worker calls — POST /transaction/initiate and
// GET /transaction/verify/:ref — in Squad's own response shapes, and serves a
// page at the checkout_url with a Pay / Abandon choice, so the whole redirect
// round trip can be walked exactly as a shopper walks it. "Pay" also fires the
// webhook the way Squad does: signed with x-squad-encrypted-body.
//
// Run it, then point the Worker at it:
//   node scripts/squad-stub.mjs &
//   (in .dev.vars) SQUAD_SECRET_KEY=sandbox_sk_stub and SQUAD_API_BASE=http://127.0.0.1:9999
import { createServer } from "node:http";
import { createHmac } from "node:crypto";

const PORT = Number(process.env.PORT || 9999);
const SECRET = process.env.SQUAD_SECRET_KEY || "sandbox_sk_stub";
const SITE = process.env.SITE_URL || "http://127.0.0.1:8787";
const txns = new Map();

const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const body = (req) => new Promise((resolve) => {
  let s = "";
  req.on("data", (c) => (s += c));
  req.on("end", () => resolve(s));
});

createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  // The API needs the secret key; the hosted checkout page (/pay/…) is what a
  // shopper's browser opens, and has none.
  if (url.pathname.startsWith("/transaction/") && (req.headers.authorization || "") !== `Bearer ${SECRET}`) {
    return json(res, 401, { status: 401, success: false, message: "Unauthorized" });
  }

  if (url.pathname === "/transaction/initiate" && req.method === "POST") {
    const b = JSON.parse(await body(req));
    if (!b.email) return json(res, 400, { title: "One or more validation errors occurred.", status: 400, errors: { email: ["The email field is required."] } });
    const ref = b.transaction_ref || `SQ${Date.now()}`;
    txns.set(ref, { ...b, transaction_ref: ref, status: "Pending" });
    return json(res, 200, {
      status: 200, success: true, message: "success",
      data: {
        checkout_url: `http://127.0.0.1:${PORT}/pay/${encodeURIComponent(ref)}`,
        transaction_ref: ref, transaction_amount: b.amount, currency: b.currency, callback_url: b.callback_url,
      },
    });
  }

  if (url.pathname.startsWith("/transaction/verify/")) {
    const ref = decodeURIComponent(url.pathname.split("/").pop());
    const t = txns.get(ref);
    if (!t) return json(res, 400, { status: 400, success: false, message: "Invalid transaction reference", data: {} });
    return json(res, 200, {
      status: 200, success: true, message: "Success",
      data: {
        transaction_amount: t.amount, transaction_ref: ref, email: t.email, transaction_status: t.status,
        transaction_currency_id: t.currency, created_at: new Date().toISOString(), transaction_type: "Card",
        gateway_transaction_ref: `${ref}_1_1`,
      },
    });
  }

  // The hosted checkout page.
  if (url.pathname.startsWith("/pay/")) {
    const ref = decodeURIComponent(url.pathname.slice(5));
    const t = txns.get(ref);
    if (!t) { res.writeHead(404); return res.end("unknown reference"); }
    const back = `${t.callback_url}${t.callback_url.includes("?") ? "&" : "?"}reference=${encodeURIComponent(ref)}`;

    if (url.searchParams.get("do") === "pay") {
      t.status = "Success";
      const payload = JSON.stringify({
        Event: "charge_successful", TransactionRef: ref,
        Body: {
          amount: t.amount, transaction_ref: ref, gateway_ref: `${ref}_1_1`, transaction_status: "Success",
          email: t.email, merchant_id: "STUB", currency: t.currency, transaction_type: "Card",
          merchant_amount: t.amount, created_at: new Date().toISOString(), meta: t.metadata || {},
          payment_information: { payment_type: "card", pan: "408408******4081", card_type: "visa" }, is_recurring: false,
        },
      });
      const sig = createHmac("sha512", SECRET).update(payload).digest("hex").toUpperCase();
      fetch(`${SITE}/api/squad/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-squad-encrypted-body": sig },
        body: payload,
      }).then((r) => console.log(`  webhook -> HTTP ${r.status}`)).catch((e) => console.log("  webhook failed", e.message));
      res.writeHead(302, { location: back });
      return res.end();
    }
    if (url.searchParams.get("do") === "abandon") {
      t.status = "Abandoned";
      res.writeHead(302, { location: back });
      return res.end();
    }

    res.writeHead(200, { "content-type": "text/html" });
    return res.end(`<!doctype html><meta charset=utf-8>
      <body style="font-family:system-ui;padding:40px;max-width:420px;margin:auto">
      <h2>Squad (stub)</h2>
      <p>${t.email} — <strong>₦${(t.amount / 100).toLocaleString()}</strong></p>
      <p><code>${ref}</code></p>
      <p><a id=pay href="?do=pay">Pay</a> &nbsp;|&nbsp; <a id=abandon href="?do=abandon">Abandon</a></p>
      </body>`);
  }

  return json(res, 404, { status: 404, success: false });
}).listen(PORT, "127.0.0.1", () => console.log(`Squad stub on http://127.0.0.1:${PORT}`));
