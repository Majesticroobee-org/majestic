// Rate limits for the public routes a script could abuse.
//
// Login, password reset and the staff sign-in code have their own throttles
// (worker/ratelimit.js), which count failures in the database. These are
// different: they count *every* call, at Cloudflare's edge, in memory —
// Cloudflare's Workers rate-limiting bindings (wrangler.jsonc → ratelimits) —
// so they cost the database nothing however hard they are hit.
//
// The limits are per IP per minute and deliberately generous. Nigerian mobile
// networks put many subscribers behind one shared address, so a limit tight
// enough to stop one person would stop a whole neighbourhood; these only stop
// something no person does — dozens of orders, or hundreds of order lookups,
// a minute from one address.
//
// Without the bindings (tests, an older wrangler) everything is allowed.

const RULES = [
  // Placing and paying for orders — each one takes stock off the shelf.
  { method: "POST", re: /^\/api\/(orders(\/[^/]+\/pay)?|pay\/[^/]+\/(claim|card))$/, binding: "RL_CHECKOUT", key: "checkout" },
  // Forms that write a row or send an email.
  { method: "POST", re: /^\/api\/(leads|inquiries(\/\d+\/messages)?|waitlist|account\/register|reviews\/request\/[^/]+)$/, binding: "RL_FORMS", key: "forms" },
  // Look-ups someone could use to guess at orders, codes or carts — and the
  // payment check, which calls out to Squad on every hit.
  { method: "GET", re: /^\/api\/(orders\/track|pay\/[^/]+|squad\/verify|cart\/recover)$/, binding: "RL_LOOKUP", key: "lookup" },
  { method: "POST", re: /^\/api\/(promos\/validate|checkouts\/activity|fulfilment\/quote)$/, binding: "RL_LOOKUP", key: "lookup" },
];

export function ruleFor(method, path) {
  return RULES.find((r) => r.method === method && r.re.test(path)) || null;
}

export async function rateLimit(c, next) {
  const rule = ruleFor(c.req.method, c.req.path);
  const limiter = rule && c.env[rule.binding];
  if (limiter && typeof limiter.limit === "function") {
    const ip = c.req.header("cf-connecting-ip") || "local";
    try {
      const { success } = await limiter.limit({ key: `${rule.key}:${ip}` });
      if (!success) {
        return c.json({ error: "Too many requests from this connection — please wait a minute and try again." }, 429, { "retry-after": "60" });
      }
    } catch { /* a limiter that can't answer never blocks a shopper */ }
  }
  return next();
}
