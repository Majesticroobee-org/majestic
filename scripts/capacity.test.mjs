// What keeps the site standing under a crowd, against the real schema.
//
//   · analytics reports from many shoppers are written together, and each
//     still gets exactly what writing it alone would have done — counters,
//     the per-session cap, new sessions created once
//   · the shared, public responses come from a short edge copy: same bytes,
//     no second database build, a key that ignores ad-click noise and changes
//     with every deploy
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { ingest, ingestMany, MAX_SESSION_EVENTS } from "../worker/insights.js";
import { cacheKey, edgeCached } from "../worker/edge-cache.js";

let failures = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`);
};

const sqlite = new DatabaseSync(":memory:");
for (const f of readdirSync("migrations").filter((x) => x.endsWith(".sql")).sort()) sqlite.exec(readFileSync(`migrations/${f}`, "utf8"));
let roundTrips = 0;
const DB = {
  prepare(sql) {
    let args = [];
    const st = () => sqlite.prepare(sql);
    return {
      bind(...a) { args = a; return this; },
      async all() { roundTrips++; return { results: st().all(...args) }; },
      async first() { roundTrips++; return st().get(...args) ?? null; },
      async run() { roundTrips++; const r = st().run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }; },
      _run() { const r = st().run(...args); return r; },
    };
  },
  async batch(list) { roundTrips++; for (const s of list) s._run(); return []; },
};
const env = { DB };
const row = (sql, ...a) => sqlite.prepare(sql).get(...a);
const settings = { insightsOn: true };

console.log("\nAnalytics, many shoppers at once");
const report = (sid, events, extra = {}) => ({ body: { sid, vid: "visitor" + sid, path: "/shop", city: "lagos", events, ...extra }, ua: "Mozilla/5.0 (iPhone)", country: "NG" });
const view = (p) => ({ type: "view_item", productId: p });
const jobs = [];
for (let s = 0; s < 120; s++) jobs.push(report(`sess${String(s).padStart(4, "0")}`, [view("a"), view("b")]));
jobs.push(report("sess0000", [{ type: "add_to_cart", productId: "a", value: 5000 }]));
roundTrips = 0;
const res = await ingestMany(env, jobs, { settings });
check("120 shoppers' reports, written", res.every((r) => r.ok), true);
check("…in a handful of database round trips, not hundreds", roundTrips <= 12, true);
check("every session exists once", row("SELECT COUNT(*) AS n FROM sessions").n, 120);
check("every event is there", row("SELECT COUNT(*) AS n FROM session_events").n, 241);
check("two reports from one shopper add up on their session", [row("SELECT views, carts, cart_value FROM sessions WHERE id='sess0000'")], [{ views: 2, carts: 1, cart_value: 5000 }]);

console.log("\nThe same answers as one at a time");
const r1 = await ingest(env, { sid: "single0001", vid: "visitorX1", events: [view("a")] }, { settings });
check("a lone report still works", r1, { ok: true, wrote: 1 });
check("a report with no valid ids is refused", (await ingestMany(env, [{ body: { sid: "x", vid: "y", events: [view("a")] } }], { settings }))[0].ok, false);
check("an empty report writes nothing", (await ingestMany(env, [{ body: { sid: "emptysess1", vid: "visitorE1", events: [] } }], { settings }))[0], { ok: true, wrote: 0 });

console.log("\nThe per-session cap holds across a coalesced flush");
// Each report carries at most MAX_BATCH (40) events; sixteen of them is 640.
const many = Array.from({ length: 40 }, () => view("z"));
const capJobs = Array.from({ length: 16 }, () => report("capsess01", many));
const capRes = await ingestMany(env, capJobs, { settings });
check("a session never logs more than the cap, however its reports are grouped", row("SELECT COUNT(*) AS n FROM session_events WHERE session_id='capsess01'").n, MAX_SESSION_EVENTS);
check("…the report past the cap is told it wrote nothing", capRes.slice(-2).map((r) => r.wrote), [40, 0]);
const after = await ingestMany(env, [report("capsess01", [view("z")])], { settings });
check("…and a later report is marked capped", after[0].capped, true);

console.log("\nSwitched off");
check("with insights off nothing is written", (await ingestMany(env, [report("offsess01", [view("a")])], { settings: { insightsOn: false } }))[0].off, true);

console.log("\nThe edge copy");
check("ad-click noise doesn't split the cache", cacheKey("https://s.shop/product/x?fbclid=1&utm_source=ig", "v1"), cacheKey("https://s.shop/product/x?utm_campaign=z&gclid=9", "v1"));
check("…but a real parameter does", cacheKey("https://s.shop/shop?category=men", "v1") === cacheKey("https://s.shop/shop?category=women", "v1"), false);
check("parameter order doesn't matter", cacheKey("https://s.shop/p?b=2&a=1", "v1"), cacheKey("https://s.shop/p?a=1&b=2", "v1"));
check("each deploy has its own copy", cacheKey("https://s.shop/", "v1") === cacheKey("https://s.shop/", "v2"), false);

// A stand-in for Cloudflare's per-data-centre cache.
const store = new Map();
globalThis.caches = { default: {
  async match(req) { const e = store.get(req.url); return e ? new Response(e.body, { headers: e.headers }) : undefined; },
  async put(req, res) { store.set(req.url, { body: await res.arrayBuffer(), headers: new Headers(res.headers) }); },
} };
let builds = 0;
const pending = [];
const app = new Hono().get("/api/store", (c) => edgeCached(c, 30, async () => { builds++; await new Promise((r) => setTimeout(r, 20)); return c.json({ n: 42 }); }))
  .get("/api/broken", (c) => edgeCached(c, 30, async () => { builds++; return c.json({ error: "x" }, 500); }));
const ctx = { waitUntil(p) { pending.push(p); }, passThroughOnException() {} };
const get = (p) => app.request("http://s.shop" + p, {}, { BUILD_SHA: "abc" }, ctx);
const burst = await Promise.all(Array.from({ length: 25 }, () => get("/api/store")));
await Promise.all(pending);
check("25 shoppers arriving together cause one build", builds, 1);
check("…and all get the same answer", (await Promise.all(burst.map((r) => r.json()))).every((j) => j.n === 42), true);
const again = await get("/api/store?utm_source=whatsapp");
check("the next shopper is served from the edge", [again.headers.get("x-edge-cache"), builds], ["hit", 1]);
check("…and the browser is still told to revalidate", again.headers.get("cache-control"), "no-cache");
builds = 0;
await get("/api/broken"); await Promise.all(pending); await get("/api/broken");
check("an error is never cached", builds, 2);

console.log(failures ? `\n${failures} capacity check(s) failed.` : "\nAll capacity checks pass.");
process.exit(failures ? 1 : 0);
