// Short-lived edge caching for the responses every shopper gets the same copy of.
//
// Why: the database (D1) is one SQLite primary. Workers scale out on their own,
// D1 does not, so what decides how many shoppers the site can carry at once is
// how many queries each of them costs. The catalogue bootstrap (/api/store) is
// ~24 queries and ~1,600 rows; the server-rendered page head is 2–7. Both are
// identical for every visitor, so with a 30-second edge copy a busy city costs
// the database one rebuild per half minute instead of one per page view.
//
// What a 30-second copy can and can't get wrong:
//   - Stock and prices can lag an admin edit by up to TTL seconds. The order
//     itself is always priced and stock-checked live (worker/shop.js), so a
//     stale "in stock" can never oversell — it can only be refused at checkout.
//   - Nothing personal is ever cached here: only routes that read no cookie,
//     no header and no account go through this.
//   - Each deploy has its own key (BUILD_SHA), so a new release never serves a
//     page that points at the previous build's script files.
//
// Cloudflare's Cache API is per data centre and only works on a custom domain
// (not workers.dev); anywhere it is missing — tests, workers.dev, local dev —
// this simply builds the response every time.

// Query parameters that never change what a page says — ad click ids, campaign
// tags, and our own return-from-payment markers. Dropped from the key so every
// ad click doesn't make (and miss) its own copy.
const NOISE = /^(utm_[a-z]+|fbclid|gclid|gbraid|wbraid|ttclid|msclkid|mc_[a-z]+|sqorder|psorder|reference|ref|_ga)$/i;

export function cacheKey(url, version) {
  const u = new URL(url);
  const keep = [...u.searchParams.entries()].filter(([k]) => !NOISE.test(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const qs = new URLSearchParams(keep).toString();
  return `https://edge-cache.internal/${encodeURIComponent(version || "dev")}${u.pathname}${qs ? `?${qs}` : ""}`;
}

// One build per key per isolate at a time: when a copy expires under load, the
// requests that arrive during the rebuild wait for it instead of each running
// the same two dozen queries.
const inflight = new Map();

/**
 * Serve `build()`'s response from the edge cache for `ttl` seconds.
 * `build` must return a Response; only a 200 is cached.
 */
export async function edgeCached(c, ttl, build) {
  const cache = typeof caches !== "undefined" && caches.default;
  if (!cache || c.req.method !== "GET") return build();
  const key = cacheKey(c.req.url, c.env.BUILD_SHA);
  const keyReq = new Request(key);
  try {
    const hit = await cache.match(keyReq);
    if (hit) {
      // The edge keeps it for `ttl`; the browser is told what the route said.
      const headers = new Headers(hit.headers);
      headers.set("cache-control", headers.get("x-client-cache-control") || "no-cache");
      headers.delete("x-client-cache-control");
      headers.set("x-edge-cache", "hit");
      return new Response(hit.body, { status: 200, headers });
    }
  } catch { /* a cache that can't answer is a miss */ }

  let pending = inflight.get(key);
  if (!pending) {
    pending = (async () => {
      const res = await build();
      if (res.status !== 200) return { res };
      const body = await res.arrayBuffer();
      const headers = new Headers(res.headers);
      return { body, headers, status: res.status };
    })().finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  const out = await pending;
  if (out.res) return out.res;

  const stored = new Headers(out.headers);
  stored.set("x-client-cache-control", out.headers.get("cache-control") || "no-cache");
  stored.set("cache-control", `public, max-age=${ttl}`);
  try {
    c.executionCtx.waitUntil(cache.put(keyReq, new Response(out.body, { status: 200, headers: stored })).catch(() => {}));
  } catch { /* no execution context (tests) — nothing to keep it for */ }
  // The browser itself always revalidates, so a shopper's next visit asks the
  // edge again rather than trusting a copy in their own browser.
  const headers = new Headers(out.headers);
  headers.set("x-edge-cache", "miss");
  return new Response(out.body, { status: 200, headers });
}
