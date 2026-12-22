// Public storefront API.
import { Hono } from "hono";
import { getSettings, loadProducts, normalizeContact, fmtNaira, displayTime, displayDate, activeLocations, promoIsLive, promoRefusal, todayInWAT, scopeCats } from "./util.js";
import { computeSegments, dealIsLive, daysBefore, embedUrlFor, firstName, NEW_ARRIVAL_DAYS, pickDailyDeal, resolveDailyDeal, applyDailyDealPricing } from "./merch.js";
import { lowStockLines } from "./inventory.js";
import { loadHomeBlocks, resolveHomeBlocks } from "./home.js";
import { ingest, queueIngest, stitchVisitor } from "./insights.js";
import { loadAffinity } from "./affinity.js";
import { loadRatings } from "./reviews.js";
import { joinList, perkFor, perkMinSpend, applySignupPerk, releaseSignupPerk } from "./signup.js";
import { planFulfilment } from "./fulfilment.js";
import { loadDeliveryAreas } from "./delivery.js";
import { localRate, pickArea } from "../src/lib/delivery.js";
import { previewOf, plain, readingMinutes } from "../src/lib/blog.js";
import { emitEvent } from "./events.js";
import { emailConfig } from "./email.js";
import { cleanAttribution } from "./attribution.js";
import { sendMetaPurchase } from "./meta.js";
import { edgeCached } from "./edge-cache.js";
import { bankAccount } from "../src/lib/bank.js";
import { payState, payView, payTokenFor, newPayToken, claimTransfer, sendTransferDetails, dueLabel } from "./transfers.js";
import { cardEnabled, initializePayment, verifyPayment, handleWebhook, resumePayment, CARD_LABEL, TRANSFER_HOLD_HOURS, isCardOrder } from "./payments.js";
import { getReward, rewardRefusal, computeRewardDiscount, claimReward, releaseReward, freeItemName } from "./rewards.js";

export const shop = new Hono();

// A promo is live when the house hasn't ended it *and* today falls inside its
// window. The window is the part that used to be decoration: the dates were
// free display text nothing read, so an expired code kept discounting.
const promoIsActive = (promo) => promoIsLive(promo);

// Resolve a cart line to its variation.
//
// Lines address a variation by `variantId` (or `sku`) — a stable identity that
// survives an admin renaming a size. `size` is still accepted as a fallback so
// carts written to localStorage by an older build, which keyed on the size
// text, keep working through the upgrade.
function findVariant(products, it) {
  if (it.variantId || it.sku) {
    for (const p of products) {
      const v = p.variants.find((x) => (it.variantId && x.id === it.variantId) || (it.sku && x.sku === it.sku));
      if (v) return { product: p, variant: v };
    }
  }
  const p = products.find((x) => x.id === it.productId);
  if (!p) return null;
  const v = it.size ? p.variants.find((x) => x.size === it.size) : null;
  return v ? { product: p, variant: v } : null;
}

function computeDiscount(promo, items) {
  // items: [{ cat, lineTotal }]
  const cats = scopeCats(promo.scope);
  const eligible = items.filter((i) => !cats || cats.includes(i.cat)).reduce((n, i) => n + i.lineTotal, 0);
  if (promo.kind === "pct") return Math.round((eligible * promo.value) / 100);
  if (promo.kind === "amt") return Math.min(promo.value, eligible);
  return 0; // "ship" handled on the shipping line
}

// The catalogue as the storefront sees it — which is the catalogue with today's
// daily deal already priced in.
//
// Every public path that quotes money goes through here rather than through
// loadProducts, because the offer has to be the same number on the countdown
// card, in the grid, in the cart and on the card charge. The admin keeps
// reading the raw table: what it edits is the usual price, not today's.
async function storeCatalogue(db, { liveOnly = true, settings = null, now = Date.now() } = {}) {
  const cfg = settings || (await getSettings(db));
  const products = await loadProducts(db, { liveOnly });
  if (cfg.dailyDealOn === false) return { products, dailyDeal: null };
  const rows = (await db.prepare("SELECT * FROM daily_deals ORDER BY starts_at").all()).results;
  const dailyDeal = resolveDailyDeal({
    // Resolved against what is published, even when the caller asked for the
    // whole table: an unpublished piece must not become today's offer.
    products: products.filter((p) => p.live !== false),
    row: pickDailyDeal(rows, now),
    auto: cfg.dailyDealAuto !== false,
    headline: cfg.dailyDealHeadline || "Daily Deal",
    now,
  });
  return { products: applyDailyDealPricing(products, dailyDeal), dailyDeal };
}

// Bootstrap payload: settings + catalogue + stores. The same for every shopper,
// so it is served from a 30-second edge copy (worker/edge-cache.js) — the order
// itself is always priced and stock-checked live.
shop.get("/store", (c) => edgeCached(c, 30, () => buildStore(c)));

async function buildStore(c) {
  const db = c.env.DB;
  const settings = await getSettings(db);
  const areasByCity = await loadDeliveryAreas(db);
  const locations = (await activeLocations(db)).map((l) => ({
    id: l.id, city: l.city, store: l.store, address: l.address, shipNGN: l.ship_ngn, shipUSD: l.ship_usd, eta: l.eta, phone: l.phone,
    // What someone needs to actually walk in — shown on the Locations page.
    hours: l.hours || "", mapsUrl: l.maps_url || "",
    // The checkout's area picker: each area with its zone's fee, delivery time
    // and free-delivery line. Empty for a city priced by one flat fee.
    areas: (areasByCity[l.id] || []).map((a) => ({ id: a.id, name: a.name, fee: a.fee, eta: a.eta, freeOver: a.freeOver })),
    unlistedArea: l.unlisted_area !== 0,
  }));
  const catRows = (await db.prepare("SELECT * FROM categories WHERE live=1 ORDER BY sort, id").all()).results;
  // Flat on the wire, a tree in the browser: `parentId` is all the storefront
  // needs to build the header rail, and sending it flat keeps one category its
  // own row rather than duplicated inside a parent.
  const categories = catRows.map((x) => ({
    id: x.id, label: x.label, desc: x.descr || "", grp: x.grp || "", imageUrl: x.image_url || null,
    parentId: x.parent_id || null,
  }));
  const { products, dailyDeal } = await storeCatalogue(db, { settings });
  // "Only 2 left in Abuja" reads off the *same* line the house set in Settings
  // — per store, because the stock is per store, and honouring any override on
  // the variation. Switched off, the lines are simply not published: there is no
  // reason for the shop's reorder points to leave the building.
  if (settings.lowStockOnStorefront !== false) {
    const lines = await lowStockLines(db, settings);
    for (const p of products) for (const v of p.variants) if (lines[v.id]) v.lowAt = lines[v.id];
  }
  const colRows = (await db.prepare("SELECT * FROM collections WHERE live=1 ORDER BY sort, created_at").all()).results;
  const colItems = (await db.prepare("SELECT * FROM collection_products ORDER BY sort").all()).results;
  const collections = colRows.map((x) => ({
    id: x.id, title: x.title, desc: x.descr,
    productIds: colItems.filter((i) => i.collection_id === x.id).map((i) => i.product_id),
  }));
  const popup = await db
    .prepare("SELECT title, message, cta FROM campaigns WHERE kind='Popup' AND status='Live' ORDER BY created_at DESC LIMIT 1")
    .first();
  // Which ways to pay the checkout may actually offer. Card depends on a
  // Squad key being present, and the storefront must know that up front —
  // offering a method the server will refuse is a dead end at the last step.
  const pay = {
    card: cardEnabled(c.env),
    transfer: !!bankAccount(settings),
    whatsapp: !!settings.contactPhone,
  };

  // ---- The merchandising shelves the header links to ----
  const today = todayInWAT();
  const dealRows = (await db.prepare("SELECT * FROM deals ORDER BY sort, created_at").all()).results.filter((d) => dealIsLive(d, today));
  const dealItems = (await db.prepare("SELECT * FROM deal_products ORDER BY sort").all()).results;
  const liveIds = new Set(products.map((p) => p.id));
  const deals = dealRows.map((d) => ({
    id: d.id, title: d.title, desc: d.descr, badge: d.badge, endsAt: d.ends_at || "",
    productIds: dealItems.filter((i) => i.deal_id === d.id).map((i) => i.product_id).filter((id) => liveIds.has(id)),
  }));
  // The stars on every card: average and count from published reviews, by the
  // people who bought the product (worker/reviews.js). Off, they are neither
  // shown nor used to order the "Top Rated" shelf.
  const ratings = settings.reviewsOn === false ? {} : await loadRatings(db);
  for (const p of products) if (ratings[p.id]) p.rating = ratings[p.id];
  const segments = computeSegments({
    products,
    sales: await bestSellerUnits(db, settings),
    categories,
    ratings,
    dealProductIds: deals.flatMap((d) => d.productIds),
    today,
    newArrivalDays: settings.newArrivalDays || NEW_ARRIVAL_DAYS,
  });
  const brands = brandsOf(products);
  const testimonials = publicTestimonials(
    (await db.prepare("SELECT * FROM testimonials WHERE live=1 ORDER BY sort, id").all()).results
  );
  // Three most recent posts, for the strip on the home page. The blog page
  // fetches its own, paged list.
  const blog = (await db.prepare(
    "SELECT slug, title, excerpt, substr(body, 1, 600) AS body_head, length(body) AS body_len, cover_url, author, tags, published_at FROM blog_posts WHERE status='published' ORDER BY COALESCE(published_at, created_at) DESC LIMIT 3"
  ).all()).results.map(blogCard);

  // The home page, as the house arranged it. Each block arrives carrying the
  // products it shows, resolved here so the browser is handed a finished list
  // rather than re-deriving the house's merchandising rules for itself.
  const catById = new Map(products.map((p) => [p.id, p.cat]));
  const homeBlocks = resolveHomeBlocks(await loadHomeBlocks(db, { liveOnly: true }), {
    order: products.map((p) => p.id),
    segments,
    collections: Object.fromEntries(collections.map((c) => [c.id, c.productIds])),
    categories,
    catOf: (id) => catById.get(id),
    // A product with nothing to sell is not a candidate for any shelf.
    sellable: new Set(products.filter((p) => (p.variants || []).length).map((p) => p.id)),
  });

  // "Other people also opened…" — the shop's own shoppers, not a guess from the
  // category tree. Small enough to ride with the catalogue; empty until the
  // graph has been built and while there is too little traffic to mean anything.
  const alsoViewed = settings.alsoViewedOn === false ? {} : await loadAffinity(db);

  // The information pages that are published, so the footer links to what
  // actually exists rather than to a list kept in the markup. Titles only —
  // the body is fetched when someone opens one.
  const pages = (await db.prepare(
    "SELECT slug, title FROM content_pages WHERE live=1 AND in_footer=1 ORDER BY sort, slug"
  ).all()).results.map((r) => ({ slug: r.slug, title: r.title }));

  // The ERP link's settings (its address, paths and field map) are the
  // shop's plumbing, not the storefront's business; nor are staff addresses.
  const publicSettings = Object.fromEntries(Object.entries(settings).filter(([k]) => !/^erp/i.test(k) && k !== "paymentAlertEmails"));
  return c.json({ settings: publicSettings, locations, categories, collections, products, popup, pay, deals, dailyDeal, segments, brands, testimonials, blog, pages, homeBlocks, alsoViewed });
}

// Units sold per product over the best-seller window. Only orders that were
// actually paid for count — a cancelled order or an abandoned card attempt is
// not a sale, and must not be able to push a product onto the shelf.
async function bestSellerUnits(db, settings) {
  const days = Math.max(7, Math.min(365, parseInt(settings.bestSellerDays, 10) || 90));
  const since = daysBefore(days);
  const rows = (await db.prepare(
    `SELECT i.product_id AS pid, SUM(i.qty) AS units
       FROM order_items i JOIN orders o ON o.no = i.order_no
      WHERE o.status <> 'Cancelled'
        AND (o.pay_status = 'paid' OR o.pay NOT IN ('Card (Squad)','Paystack'))
        AND date(o.placed_at) >= ?
      GROUP BY i.product_id`
  ).bind(since).all()).results;
  return rows.map((r) => ({ productId: r.pid, units: r.units }));
}

// Brands are the labels on the bottles the house actually carries — derived
// from the catalogue rather than kept in a second list that could drift out of
// step with it.
function brandsOf(products) {
  const by = new Map();
  for (const p of products) {
    const name = (p.brand || "").trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const hit = by.get(key) || { id: key.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), name, count: 0, imageUrl: null };
    hit.count += 1;
    hit.imageUrl = hit.imageUrl || p.imageUrl || null;
    by.set(key, hit);
  }
  return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// The embed URL is built server-side from the stored post id, so the browser
// never has to parse a pasted link and a malformed one simply has no frame.
function publicTestimonials(rows) {
  return rows.map((t) => ({
    id: t.id, kind: t.kind, embedUrl: embedUrlFor(t.kind, t.ref), url: t.url,
    author: t.author, handle: t.handle, quote: t.quote, rating: t.rating, city: t.city,
    productId: t.product_id || null, thumbUrl: t.thumb_url || null,
  }));
}

function blogCard(r) {
  return {
    slug: r.slug, title: r.title,
    // A *preview*, not the article. Clamped on the way out as well as on the
    // way in, so the posts written before the limit existed come back short
    // without anyone having to re-edit them — and derived from the opening of
    // the story for a post whose writer left the box empty. See src/lib/blog.js.
    excerpt: previewOf(r.excerpt, r.body_head !== undefined ? r.body_head : r.body),
    // Whether the writer wrote the preview themselves. The post page shows it
    // as the standfirst under the title only then — a preview derived from the
    // opening paragraph would print that paragraph twice.
    hasOwnPreview: !!plain(r.excerpt).trim(),
    // Minutes to read. A card only has the story's length, not the story, so
    // it estimates at six characters a word; the post page counts properly.
    readMins: r.body !== undefined ? readingMinutes(r.body) : Math.max(1, Math.round((r.body_len || 0) / 6 / 220)),
    coverUrl: r.cover_url || null,
    author: r.author, tags: (r.tags || "").split(",").map((s) => s.trim()).filter(Boolean),
    publishedAt: r.published_at || "",
    published: r.published_at ? displayDate(new Date(String(r.published_at).replace(" ", "T") + "Z")) : "",
  };
}

// ---- The blog -------------------------------------------------------------

shop.get("/blog", async (c) => {
  const db = c.env.DB;
  const tag = String(c.req.query("tag") || "").trim().toLowerCase();
  const limit = Math.max(1, Math.min(50, parseInt(c.req.query("limit"), 10) || 24));
  const rows = (await db.prepare(
    "SELECT slug, title, excerpt, substr(body, 1, 600) AS body_head, length(body) AS body_len, cover_url, author, tags, published_at FROM blog_posts WHERE status='published' ORDER BY COALESCE(published_at, created_at) DESC LIMIT ?"
  ).bind(limit).all()).results.map(blogCard);
  const tags = [...new Set(rows.flatMap((r) => r.tags))].sort();
  return c.json({ posts: tag ? rows.filter((r) => r.tags.some((t) => t.toLowerCase() === tag)) : rows, tags });
});

shop.get("/blog/:slug", async (c) => {
  const db = c.env.DB;
  const row = await db.prepare("SELECT * FROM blog_posts WHERE slug=? AND status='published'").bind(c.req.param("slug")).first();
  if (!row) return c.json({ error: "That story isn't here." }, 404);
  const more = (await db.prepare(
    "SELECT slug, title, excerpt, substr(body, 1, 600) AS body_head, length(body) AS body_len, cover_url, author, tags, published_at FROM blog_posts WHERE status='published' AND slug<>? ORDER BY COALESCE(published_at, created_at) DESC LIMIT 3"
  ).bind(row.slug).all()).results.map(blogCard);
  // A post whose writer put the whole article in the preview box and left the
  // story empty: the preview box is the only copy of that writing, so it is
  // served as the story rather than lost behind a two-line preview.
  const body = String(row.body || "").trim() ? row.body : String(row.excerpt || "");
  const card = blogCard({ ...row, body });
  const onlyPreview = !String(row.body || "").trim();
  return c.json({ post: { ...card, hasOwnPreview: card.hasOwnPreview && !onlyPreview, body }, more });
});

// One information page. Unpublished reads as missing, so a draft is never
// reachable by guessing its address.
shop.get("/pages/:slug", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM content_pages WHERE slug=? AND live=1").bind(c.req.param("slug")).first();
  if (!row) return c.json({ error: "No such page." }, 404);
  return c.json({
    page: {
      slug: row.slug, title: row.title, eyebrow: row.eyebrow || "", body: row.body || "",
      seoTitle: row.seo_title || "", seoDesc: row.seo_desc || "",
      updatedAt: row.updated_at,
    },
  });
});

// ---- Purchase proof -------------------------------------------------------
//
// What the little "someone just bought this" note is built from: real, paid
// orders, reduced to a first name, a city and what was bought. No surname, no
// contact detail and no order number ever leaves this endpoint — it is a public
// route, so what it returns is what anyone can read.
// Every open tab polls this every two minutes; one edge copy a minute serves
// them all.
shop.get("/social-proof", (c) => edgeCached(c, 60, () => socialProof(c)));
async function socialProof(c) {
  const db = c.env.DB;
  const settings = await getSettings(db);
  if (settings.purchasePopups === false) return c.json({ enabled: false, purchases: [] });
  // Recent buys only: a note that someone bought something three weeks ago
  // reads as a quiet shop, not a busy one. Two days by default.
  const hours = Math.max(1, Math.min(720, parseInt(settings.purchasePopupHours, 10) || 48));
  const rows = (await db.prepare(
    `SELECT o.customer, o.city, o.placed_at, i.name AS item, i.size
       FROM orders o JOIN order_items i ON i.order_no = o.no
      WHERE o.status <> 'Cancelled'
        AND (o.pay_status = 'paid' OR o.pay NOT IN ('Card (Squad)','Paystack'))
        AND o.placed_at >= datetime('now', ?)
      ORDER BY o.placed_at DESC
      LIMIT 40`
  ).bind(`-${hours} hours`).all()).results;
  const seen = new Set();
  const purchases = [];
  for (const r of rows) {
    const name = firstName(r.customer);
    if (!name) continue;
    // One line per order per product — the same buyer's second bottle of the
    // same thing is not a second event worth showing.
    const key = `${name}|${r.item}|${r.size}|${String(r.placed_at).slice(0, 10)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const at = new Date(String(r.placed_at).replace(" ", "T") + "Z");
    purchases.push({
      name,
      city: (r.city || "").charAt(0).toUpperCase() + (r.city || "").slice(1),
      item: r.size ? `${r.item} ${r.size}` : r.item,
      // The browser says "2 hours ago" from this; `when` is the fallback.
      at: at.toISOString(),
      when: displayDate(at),
    });
    if (purchases.length >= 12) break;
  }
  return c.json({
    enabled: true,
    intervalMs: Math.max(4000, Math.min(120000, parseInt(settings.purchasePopupIntervalMs, 10) || 14000)),
    purchases,
  });
}

// Joining the list: the sign-up pop-up (name, email, phone, email consent —
// and the sign-up gift on the next order) or the newsletter box (email only).
// See worker/signup.js.
shop.post("/leads", async (c) => {
  const b = await c.req.json().catch(() => ({}));
  const db = c.env.DB;
  const source = String(b.source || "popup").slice(0, 40);
  const offer = source === "popup";
  if (offer && !String(b.name || "").trim()) return c.json({ error: "Enter your name." }, 400);
  const settings = await getSettings(db);
  const r = await joinList(db, {
    email: b.email, name: b.name, phone: b.phone, source,
    // The newsletter box is an explicit "send me emails"; the pop-up asks.
    optIn: offer ? !!b.marketingOptIn : true,
    perk: offer ? perkFor(settings) : "",
  });
  if (!r.ok) return c.json({ error: r.error }, 400);
  // Someone with an account who says yes to emails here has said yes there too.
  if (offer && b.marketingOptIn) {
    await db.prepare("UPDATE customers SET marketing_opt_in=1 WHERE email=?").bind(String(b.email).trim().toLowerCase()).run();
  }
  return c.json({ ok: true, perk: r.perk });
});

// One code box on the checkout page, two tables behind it.
//
// Sale codes are read first and reward codes second, which is also the order
// `mintCode` protects: a reward can never be issued with a code the promos
// table already holds, so nothing minted here is unreachable.
//
// `contact` is optional — the shopper may not have typed their email yet — and
// a reward bound to someone else is only *hard* refused when the order is
// actually placed. Sending it when it's known means the refusal arrives while
// there is still something to do about it.
shop.post("/promos/validate", async (c) => {
  const { code, items, contact = "" } = await c.req.json();
  const db = c.env.DB;
  const clean = String(code || "").trim().toUpperCase();

  // Deal pricing first: a percentage code discounts what the shopper is
  // actually being charged today, not yesterday's shelf price.
  const { products } = await storeCatalogue(db, { liveOnly: false });
  const lines = (items || []).map((it) => {
    const hit = findVariant(products, it);
    return hit
      ? { cat: hit.product.cat, unit: hit.variant.ngn, variantId: hit.variant.id, lineTotal: hit.variant.ngn * (it.qty || 1) }
      : null;
  }).filter(Boolean);
  const subtotal = lines.reduce((n, l) => n + l.lineTotal, 0);

  const promo = await db.prepare("SELECT * FROM promos WHERE code=?").bind(clean).first();
  if (promo) {
    // Tell the shopper *why*: "that code has expired" sends them looking for a
    // current one, where a bare "invalid" reads as the checkout being broken.
    if (!promoIsActive(promo)) return c.json({ valid: false, reason: promoRefusal(promo) });
    const discount = computeDiscount(promo, lines);
    return c.json({ valid: true, type: "promo", code: promo.code, kind: promo.kind, value: promo.value, scope: promo.scope, desc: promo.descr, discount, freeShip: promo.kind === "ship" });
  }

  const reward = await getReward(db, clean);
  if (reward) {
    const refusal = rewardRefusal(reward, { contact, subtotal });
    if (refusal) return c.json({ valid: false, reason: refusal });
    const { discount, freeShip, reason } = computeRewardDiscount(reward, lines);
    if (reason) return c.json({ valid: false, reason });
    return c.json({
      valid: true, type: "reward", code: reward.code, kind: reward.kind, value: reward.value,
      scope: reward.scope, desc: reward.descr, minSpend: reward.min_spend,
      freeVariantId: reward.free_variant_id, freeItem: await freeItemName(db, reward.free_variant_id),
      expiresAt: reward.expires_at || "", discount, freeShip,
    });
  }

  return c.json({ valid: false, reason: "That code isn't recognised." });
});

// The behavioural stream (F4). One batch of events from one visit.
//
// Deliberately the least interesting endpoint in the Worker: it answers 204 to
// everything, because it is called by `sendBeacon` on a page that is already
// closing and nothing may ever be shown to a shopper on account of it. A
// refusal is silent and the visit carries on.
//
// What bounds it is a ceiling on what can be *stored*, not on how often it may
// be called: forty events to a request, six hundred to a session, and a session
// id that has to look like one. Past that a request costs one UPDATE and
// writes nothing, however many arrive. The login throttle is deliberately not
// reused here — that is a security table counting failures, and pouring ordinary
// traffic through it would both pollute it and throttle real shoppers. The outer
// layer for this endpoint is a Cloudflare rate-limiting rule (BUILD-MAP §6).
shop.post("/track", async (c) => {
  try {
    const raw = await c.req.text();
    // A report is a few events; anything this large is not one.
    if (raw.length > 32 * 1024) return c.body(null, 204);
    const job = {
      body: JSON.parse(raw),
      ua: c.req.header("user-agent") || "",
      country: c.req.header("cf-ipcountry") || "",
      cfVerifiedBot: !!(c.req.raw.cf && c.req.raw.cf.verifiedBotCategory),
    };
    // Reports from every shopper this instance is serving leave together
    // (worker/insights.js, queueIngest). Without an execution context — tests,
    // scripts — the report is written straight away.
    let waitUntil = null;
    try { waitUntil = (p) => c.executionCtx.waitUntil(p); } catch { /* none */ }
    if (waitUntil) queueIngest(c.env, waitUntil, job);
    else await ingest(c.env, job.body, job);
  } catch { /* measurement never surfaces to a shopper */ }
  return c.body(null, 204);
});

// Track abandoned checkouts. Upserts by phone/email.
//
// It now keeps *what was in the cart*, and a token that puts it back. The
// automation has been enqueuing "you left something" since Phase 1 and could
// only ever drop the shopper on the home page to find it again; most do not.
// The token is random, names one row, and carries nothing — the row is already
// keyed on a contact the shopper typed into our own checkout.
shop.post("/checkouts/activity", async (c) => {
  const { name, phone, email, city, value, stage, items } = await c.req.json();
  const key = normalizeContact(email || phone);
  if (!key) return c.json({ ok: false });
  const db = c.env.DB;
  const lines = JSON.stringify(
    (Array.isArray(items) ? items : []).slice(0, 30).map((i) => ({
      variantId: parseInt(i.variantId, 10) || null,
      qty: Math.max(1, Math.min(50, parseInt(i.qty, 10) || 1)),
    })).filter((i) => i.variantId)
  );
  const existing = await db.prepare("SELECT token FROM abandoned_checkouts WHERE contact_key=?").bind(key).first();
  const token = (existing && existing.token) || crypto.randomUUID().replace(/-/g, "");
  await db
    .prepare(
      `INSERT INTO abandoned_checkouts (contact_key, name, phone, email, city, value_ngn, stage, converted, updated_at, token, items)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, datetime('now'), ?, ?)
       ON CONFLICT(contact_key) DO UPDATE SET name=excluded.name, phone=excluded.phone, email=excluded.email,
         city=excluded.city, value_ngn=excluded.value_ngn, stage=excluded.stage, converted=0,
         updated_at=datetime('now'), token=COALESCE(abandoned_checkouts.token, excluded.token), items=excluded.items`
    )
    .bind(key, name || "", phone || "", email || "", city || "", Math.round(value || 0), stage || "Cart", token, lines)
    .run();
  return c.json({ ok: true });
});

// One tap back into the cart someone left.
//
// The link answers with the lines only — never the name, the address or the
// contact it is keyed on. A recovery link that leaked a customer's details to
// whoever it was forwarded to would be a worse bargain than the sale it wins.
shop.get("/cart/recover", async (c) => {
  const token = String(c.req.query("t") || "").trim();
  if (!/^[a-f0-9]{16,64}$/i.test(token)) return c.json({ items: [] });
  const db = c.env.DB;
  const row = await db.prepare("SELECT * FROM abandoned_checkouts WHERE token=? AND converted=0").bind(token).first();
  if (!row) return c.json({ items: [] });
  let lines = [];
  try { lines = JSON.parse(row.items || "[]"); } catch { lines = []; }
  if (!lines.length) return c.json({ items: [] });

  // Only what can still actually be bought — the shopper is being sent back to
  // a cart, and a cart that prices something withdrawn is a dead end at the
  // last step rather than at the first.
  const ids = lines.map((l) => l.variantId);
  const live = (await db.prepare(
    `SELECT v.id, v.product_id, v.sku, v.size FROM variants v JOIN products p ON p.id = v.product_id
      WHERE v.active = 1 AND p.live = 1 AND v.id IN (${ids.map(() => "?").join(",")})`
  ).bind(...ids).all()).results;
  const byId = new Map(live.map((v) => [v.id, v]));
  const items = lines
    .filter((l) => byId.has(l.variantId))
    .map((l) => {
      const v = byId.get(l.variantId);
      return { id: v.product_id, variantId: v.id, sku: v.sku, size: v.size, qty: l.qty };
    });
  await db.prepare("UPDATE abandoned_checkouts SET recovered_at=datetime('now') WHERE token=?").bind(token).run();
  return c.json({ items, city: row.city || "" });
});

shop.post("/inquiries", async (c) => {
  const { name, contact, channel, subject, city, message } = await c.req.json();
  if (!message || !String(message).trim()) return c.json({ error: "A message is required." }, 400);
  const db = c.env.DB;
  const guestKey = crypto.randomUUID();
  const r = await db
    .prepare("INSERT INTO inquiries (name, contact, channel, subject, city, guest_key) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(name || "Guest", contact || "", channel || "Live chat", subject || String(message).slice(0, 60), city || "", guestKey)
    .run();
  await db
    .prepare("INSERT INTO inquiry_messages (inquiry_id, from_us, text) VALUES (?, 0, ?)")
    .bind(r.meta.last_row_id, String(message).trim())
    .run();
  return c.json({ ok: true, id: r.meta.last_row_id, key: guestKey });
});

// Follow-up messages from the same guest session (live chat thread).
shop.post("/inquiries/:id/messages", async (c) => {
  const { key, message } = await c.req.json();
  if (!message || !String(message).trim()) return c.json({ error: "A message is required." }, 400);
  const db = c.env.DB;
  const inq = await db.prepare("SELECT id, guest_key FROM inquiries WHERE id=?").bind(parseInt(c.req.param("id"), 10)).first();
  if (!inq || !inq.guest_key || inq.guest_key !== key) return c.json({ error: "Not found." }, 404);
  await db.prepare("INSERT INTO inquiry_messages (inquiry_id, from_us, text) VALUES (?, 0, ?)").bind(inq.id, String(message).trim()).run();
  await db.prepare("UPDATE inquiries SET status='Open' WHERE id=? AND status='Resolved'").bind(inq.id).run();
  return c.json({ ok: true });
});

// Back-in-stock waitlist — "Notify me" on sold-out products.
shop.post("/waitlist", async (c) => {
  const { productId, variantId, sku, size, contact, city } = await c.req.json();
  if (!productId || !contact || !String(contact).trim()) return c.json({ error: "Product and a contact are required." }, 400);
  // Resolve to the exact variation so the back-in-stock alert fires for the
  // size the shopper actually wanted, not just any size of the product.
  const hit = findVariant(await loadProducts(c.env.DB), { productId, variantId, sku, size });
  await c.env.DB.prepare("INSERT INTO stock_waitlist (product_id, variant_id, size, contact, city) VALUES (?, ?, ?, ?, ?)")
    .bind(productId, hit ? hit.variant.id : null, hit ? hit.variant.size : size || null, String(contact).trim(), city || null).run();
  await emitEvent(c.env, "waitlist_joined", { entity: productId, payload: { productId, contact: String(contact).trim() }, ctx: c.executionCtx });
  return c.json({ ok: true });
});

// Order numbers come from one atomic counter (migration 0037): two checkouts in
// the same instant can never be handed the same number. An imported or
// hand-entered order that already holds the next number is stepped over.
async function nextOrderNo(db) {
  for (let i = 0; i < 20; i++) {
    const row = await db.prepare("UPDATE counters SET v = v + 1 WHERE k = 'order_no' RETURNING v").first();
    if (!row) {
      // A database the migration hasn't reached yet: the old way, once.
      const last = await db.prepare(
        "SELECT no FROM orders WHERE substr(no, 4) GLOB '[0-9]*' AND substr(no, 4) NOT GLOB '*[^0-9]*' ORDER BY CAST(substr(no, 4) AS INTEGER) DESC LIMIT 1"
      ).first();
      const n = last ? parseInt(last.no.slice(3), 10) : NaN;
      return "MR-" + (Number.isFinite(n) ? n + 1 : 10001);
    }
    const no = "MR-" + row.v;
    if (!(await db.prepare("SELECT 1 FROM orders WHERE no=?").bind(no).first())) return no;
  }
  throw new Error("couldn't allocate an order number");
}

// Resolve cart items against the live catalogue. Returns { lines } or { error }.
async function resolveLines(db, items) {
  const { products } = await storeCatalogue(db);
  const lines = [];
  for (const it of items) {
    const hit = findVariant(products, it);
    const qty = Math.max(1, Math.min(50, Math.round(it.qty || 1)));
    if (!hit) return { error: "An item in your cart is no longer available." };
    const { product: p, variant: v } = hit;
    // `unit` and `variantId` are here for the reward engine: a "one product
    // free" reward takes off one unit's price, not a whole line.
    lines.push({ product: p, variant: v, qty, cat: p.cat, unit: v.ngn, variantId: v.id, lineTotal: v.ngn * qty });
  }
  return { lines };
}

// Where in the city the order is going, and what that costs. A city whose
// areas are zoned needs the shopper's area before it can price a delivery; one
// that isn't is priced by the store's standard fee as it always was.
//
// Returns { local, area, zone, label, required, error } — `local` is the rate
// for a parcel from the buyer's own store (see src/lib/delivery.js).
async function deliveryRate(db, { city, areaId, locations, settings }) {
  const loc = locations.find((l) => l.id === city);
  const areas = (await loadDeliveryAreas(db))[city] || [];
  const picked = pickArea({ areaId, areas, allowUnlisted: !loc || loc.unlisted_area !== 0 });
  const local = localRate({
    cityId: city, standardFee: loc ? loc.ship_ngn : 2500, standardEta: loc ? loc.eta : "", area: picked.area, settings,
  });
  return { ...picked, local, zone: picked.area ? picked.area.zone : "" };
}

// What the shopper is shown before they commit: which store (or stores) their
// order ships from, and what each parcel costs. The checkout page calls this
// whenever the cart, the city, the area or the fulfilment choice changes.
shop.post("/fulfilment/quote", async (c) => {
  const db = c.env.DB;
  const { city, fulfill, items, area } = await c.req.json();
  const locations = await activeLocations(db);
  if (!locations.some((l) => l.id === city)) return c.json({ error: "Pick a city first." }, 400);
  if (!Array.isArray(items) || !items.length) return c.json({ error: "Your cart is empty." }, 400);
  const { lines, error } = await resolveLines(db, items);
  if (error) return c.json({ error }, 400);
  const settings = await getSettings(db);
  const collect = fulfill === "collect";
  const where = await deliveryRate(db, { city, areaId: area, locations, settings });
  const plan = planFulfilment({ lines, locations, city, settings, fulfil: collect ? "collect" : "delivery", local: where.local });
  // Without an area the plan still answers which stores it ships from — but the
  // fee would be a guess, so the shopper is asked for the area instead of shown
  // a number that changes once they give it.
  return c.json({ plan: { ...publicPlan(plan), areaNeeded: !collect && !!where.error } });
});

// What the shopper is shown: when each delivery arrives, what it costs, and
// what is in it. Which store it leaves from is the shop's concern, not theirs,
// so the store and city names stop here.
function publicPlan(plan) {
  return {
    mode: plan.mode,
    needsConfirmation: plan.needsConfirmation,
    shipTotal: plan.shipTotal,
    collectBlocked: !!plan.collectBlocked,
    unavailable: plan.unavailable,
    deliveries: plan.shipments.map((s) => ({
      eta: s.eta,
      ship: s.ship,
      items: s.items.map((i) => ({ name: i.name, size: i.size, qty: i.qty })),
    })),
  };
}

const PAY_METHODS = { card: CARD_LABEL, transfer: "Bank transfer", whatsapp: "WhatsApp" };

// Everything the shopper types is checked here rather than in the browser, so a
// request that skips the form still can't write a half-formed order.
function validateOrder({ customer, city, fulfill, pay, items, locations }) {
  if (!customer.name || !String(customer.name).trim()) return "Enter your name.";
  if (!customer.phone || !String(customer.phone).trim()) return "Enter your phone number.";
  if (fulfill === "delivery" && (!customer.address || !String(customer.address).trim())) return "Enter a delivery address.";
  if (!Array.isArray(items) || !items.length) return "Your cart is empty.";
  if (!locations.some((l) => l.id === city)) return "Choose a city.";
  if (!PAY_METHODS[pay]) return "Choose how you'd like to pay.";
  // The gateway keys a transaction to an email address — it is where the receipt
  // goes and how a charge is reconciled, so a card order can't proceed without
  // one. A WhatsApp order is settled in the chat and only needs the phone.
  const email = String(customer.email || "").trim();
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  if (pay === "card" && !emailOk) return "Enter a valid email address for your receipt.";
  // A transfer is made after the shopper has left the page, so the account
  // details, the deadline and the reminders have to have somewhere to go.
  if (pay === "transfer" && !emailOk) return "Enter a valid email address. We'll send the account details and your payment deadline there.";
  return null;
}

shop.post("/orders", async (c) => {
  const db = c.env.DB;
  const body = await c.req.json();
  const { customer = {}, city, fulfill, promo: promoCode, items, acceptSplit, area: areaId } = body;
  // A checkout page opened before the switch to Squad still says "paystack".
  const pay = body.pay === "paystack" ? "card" : body.pay;
  // Where the shopper came from (an ad, a tagged link, a referring site), and
  // whether they accepted marketing cookies — which alone lets the sale be
  // reported to Meta. See worker/attribution.js and worker/meta.js.
  const src = cleanAttribution(body.attribution);
  const adConsent = body.adConsent === true;

  const locations = await activeLocations(db);
  const invalid = validateOrder({ customer, city, fulfill, pay, items, locations });
  if (invalid) return c.json({ error: invalid }, 400);
  if (pay === "card" && !cardEnabled(c.env))
    return c.json({ error: "Card payment is unavailable right now — choose bank transfer or WhatsApp." }, 400);

  const settings = await getSettings(db);
  // With no account to pay into, a transfer order could never be paid.
  if (pay === "transfer" && !bankAccount(settings))
    return c.json({ error: "Bank transfer is unavailable right now. Please choose another way to pay." }, 400);
  const collect = fulfill === "collect";
  // Where in the city it is going decides what the delivery costs, so a zoned
  // city refuses a delivery without an area rather than guessing one.
  const where = await deliveryRate(db, { city, areaId, locations, settings });
  if (!collect && where.error) return c.json({ error: where.error, areaNeeded: true }, 400);
  const resolved = await resolveLines(db, items);
  if (resolved.error) return c.json({ error: resolved.error }, 400);
  const lines = resolved.lines;

  const subtotal = lines.reduce((n, l) => n + l.lineTotal, 0);

  // The one code box, resolved the same way the validate endpoint resolves it:
  // a public sale code first, a personal reward second. The discount is the
  // server's own arithmetic over the server's own lines — the browser's
  // preview of it is never read.
  let promo = null;
  let reward = null;
  let discount = 0;
  let freeShipPromo = false;
  const contactForReward = (customer.email || "").trim() || (customer.phone || "").trim();
  if (promoCode && String(promoCode).trim()) {
    const clean = String(promoCode).trim().toUpperCase();
    promo = await db.prepare("SELECT * FROM promos WHERE code=?").bind(clean).first();
    if (promo) {
      if (!promoIsActive(promo)) return c.json({ error: promoRefusal(promo) }, 400);
      discount = computeDiscount(promo, lines);
      freeShipPromo = promo.kind === "ship";
    } else {
      reward = await getReward(db, clean);
      // A reward is bound to the contact it was issued to, and here — unlike at
      // validate time — that contact is known, so the check is the real one.
      const refusal = rewardRefusal(reward, { contact: contactForReward, subtotal });
      if (refusal) return c.json({ error: refusal }, 400);
      const worth = computeRewardDiscount(reward, lines);
      if (worth.reason) return c.json({ error: worth.reason }, 400);
      discount = worth.discount;
      freeShipPromo = worth.freeShip;
    }
  }

  // The plan is recomputed here rather than trusted from the client, so the
  // parcels and the delivery total are always the server's own.
  const plan = planFulfilment({ lines, locations, city, settings, fulfil: collect ? "collect" : "delivery", local: where.local });
  if (plan.mode === "unavailable") {
    const what = plan.unavailable.map((u) => `${u.name} (${u.size})`).join(", ");
    return c.json({
      error: plan.collectBlocked
        ? `Not available to collect: ${what}. Switch to delivery.`
        : `Out of stock: ${what}. Remove it to continue.`,
      plan: publicPlan(plan),
    }, 400);
  }
  // Several deliveries cost more than one, so the buyer sees the arrangement
  // before the order is written.
  if (plan.needsConfirmation && !acceptSplit) {
    return c.json({
      error: `Your order arrives in ${plan.shipments.length} deliveries — confirm to continue.`,
      plan: publicPlan(plan),
      needsConfirmation: true,
    }, 409);
  }

  const loc = plan.primary;
  const allInCity = plan.mode === "single" && plan.shipments[0].locationId === city;
  const cityLoc = locations.find((l) => l.id === city);
  const fromLoc = locations.find((l) => l.id === loc) || cityLoc;

  let shipping = fulfill === "collect" ? 0 : plan.shipTotal;
  if (freeShipPromo) shipping = 0;
  const total = subtotal - discount + shipping;
  // Which store each line comes from, for the order_items rows and stock.
  // Keyed on the variation's id: two sizes of one fragrance can ship from
  // different stores, and the size label is not an identity.
  const lineLocation = new Map();
  for (const s of plan.shipments) for (const i of s.items) lineLocation.set(i.variantId, s.locationId);

  const no = await nextOrderNo(db);
  const payToken = newPayToken();

  // Spend the reward *before* the order is written. The claim is a conditional
  // UPDATE, so when two checkouts race on one code the database picks the
  // winner and the loser is refused — rather than both being given a discount
  // and the second UPDATE quietly changing nothing.
  if (reward && !(await claimReward(db, reward.code, no))) {
    return c.json({ error: "That reward has already been used." }, 400);
  }

  const holdForMeta = adConsent && !!(settings.metaPixelId && c.env.META_CAPI_TOKEN);
  const payLabels = PAY_METHODS;
  const method = fulfill === "collect" ? "Click & collect" : "Delivery";
  const now = new Date();

  const statements = [
    db.prepare(
      `INSERT INTO orders (no, customer, phone, email, city, address, delivery_area, delivery_zone, fulfilled_from, method, pay, pay_status, status,
        promo_code, reward_code, subtotal, discount, shipping, total, all_in_city, placed_at,
        src_source, src_medium, src_campaign, src_click, src_click_id, src_referrer, src_landing, src_fbc, src_fbp,
        ad_consent, capi_ip, capi_ua, pay_token)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'Processing', ?, ?, ?, ?, ?, ?, ?, datetime('now'),
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      no, customer.name.trim(), customer.phone.trim(), (customer.email || "").trim(), city,
      (customer.address || "").trim(),
      // As priced: the area and the zone it was in, kept as text so a zone
      // edited later doesn't rewrite what this order was charged for.
      collect ? "" : where.label, collect ? "" : where.zone,
      loc, method, payLabels[pay] || CARD_LABEL,
      promo ? promo.code : null, reward ? reward.code : null,
      subtotal, discount, shipping, total, allInCity ? 1 : 0,
      src.source, src.medium, src.campaign, src.click, src.clickId, src.referrer, src.landing, src.fbc, src.fbp,
      adConsent ? 1 : 0,
      // Held only for the Conversions API — only with consent, only when it is
      // set up, and cleared once the event has gone.
      holdForMeta ? (c.req.header("cf-connecting-ip") || null) : null,
      holdForMeta ? String(c.req.header("user-agent") || "").slice(0, 400) || null : null,
      payToken
    ),
  ];
  for (const s of plan.shipments) {
    statements.push(
      db.prepare("INSERT INTO order_shipments (order_no, location_id, ship_ngn, eta, sort) VALUES (?, ?, ?, ?, ?)")
        .bind(no, s.locationId, fulfill === "collect" ? 0 : s.ship, s.eta, plan.shipments.indexOf(s))
    );
  }
  for (const l of lines) {
    const from = lineLocation.get(l.variant.id) || loc;
    statements.push(
      db.prepare("INSERT INTO order_items (order_no, product_id, variant_id, sku, name, size, qty, unit_ngn, location_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(no, l.product.id, l.variant.id, l.variant.sku || null, l.product.name, l.variant.size, l.qty, l.variant.ngn, from)
    );
    // Reserve stock at the store that parcel ships from. Not clamped: if a
    // shopper who checked out a moment earlier took the last one, this would
    // go below zero, and the database refuses it (migration 0037), which
    // aborts this whole order — rather than selling a bottle nobody has.
    statements.push(
      db.prepare("UPDATE stock SET qty = qty - ? WHERE variant_id=? AND location_id=?").bind(l.qty, l.variant.id, from)
    );
  }
  // The timeline a shopper reads. Each line says what has happened to their
  // order — not how the system decided it. Which store was chosen and why is
  // the shop's business; the delivery date is theirs. Nothing is "Confirmed"
  // until the money is: markPaid (worker/payments.js) ticks that step.
  const t = displayTime(now);
  const events = [
    ["Order placed", `${payLabels[pay]} — ${fmtNaira(total)}`, t, 1, 0, 1],
    ["Awaiting payment", "", null, 1, 1, 2],
    ["Confirmed", plan.shipments.length > 1 ? `Arriving in ${plan.shipments.length} deliveries` : "", null, 0, 0, 3],
    ["Packed", "", null, 0, 0, 4],
    [
      fulfill === "collect" ? "Ready to collect" : "On its way",
      fulfill === "collect" ? "Ready in about 3 hours — we'll text you" : plan.shipments.map((s) => s.eta).join(" · "),
      null, 0, 0, 5,
    ],
  ];
  for (const e of events) {
    statements.push(db.prepare("INSERT INTO order_events (order_no, step, detail, at, done, current, sort) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(no, ...e));
  }
  if (promo) {
    statements.push(db.prepare("UPDATE promos SET redemptions = redemptions + 1 WHERE code=?").bind(promo.code));
  }
  // A transfer or WhatsApp order holds its stock until staff confirm the
  // money or move it on — not forever. A card order gets its (shorter) hold
  // when the checkout opens (worker/payments.js).
  if (pay !== "card") {
    statements.push(db.prepare("UPDATE orders SET pay_expires_at = datetime('now', ?) WHERE no=?").bind(`+${TRANSFER_HOLD_HOURS} hours`, no));
  }
  const contactKey = normalizeContact(customer.email || customer.phone);
  if (contactKey) {
    statements.push(db.prepare("UPDATE abandoned_checkouts SET converted=1, updated_at=datetime('now') WHERE contact_key=?").bind(contactKey));
  }
  try {
    await db.batch(statements);
  } catch (e) {
    // The code is already spent but the order it was spent on does not exist.
    // Put it back — scoped to this order number, so a code another checkout
    // has legitimately taken in the meantime is never resurrected.
    if (reward) await releaseReward(db, reward.code, no);
    if (/out_of_stock/.test(String(e && e.message))) {
      return c.json({ error: "Someone just bought the last of an item in your cart. Please check your cart and try again.", soldOut: true }, 409);
    }
    throw e;
  }

  // A sign-up gift waiting for this buyer rides on this order (worker/signup.js).
  const gift = await applySignupPerk(db, {
    no, email: customer.email, phone: customer.phone,
    spend: subtotal - discount, minSpend: perkMinSpend(settings),
  });

  // An order is an identification too: a guest who has never signed in still
  // just told the shop who they are. Their earlier visits are attached to that
  // record, which is what makes "how many times did they look before they
  // bought" answerable at all.
  const guestEmail = (customer.email || "").trim().toLowerCase();
  if (guestEmail) {
    const cust = await db.prepare("SELECT id FROM customers WHERE email=?").bind(guestEmail).first();
    if (cust) await stitchVisitor(c.env, c.req.header("x-mr-visitor"), cust.id);
  }

  await emitEvent(c.env, "order_placed", {
    entity: no,
    payload: { orderNo: no, name: customer.name.trim(), email: (customer.email || "").trim(), phone: customer.phone.trim(), contact: (customer.email || "").trim() || customer.phone.trim(), total, city },
    ctx: c.executionCtx,
  });

  // What the confirmation screen shows. Where it is coming from is left out on
  // purpose — the shopper needs the date and the address, not the warehouse.
  const order = {
    no,
    totalLabel: fmtNaira(total),
    total,
    pay: payLabels[pay],
    payKey: pay,
    method,
    deliverTo: fulfill === "collect"
      ? `${fromLoc.store}, ${fromLoc.address}`
      : [(customer.address || "").trim(), where.area ? where.label : ""].filter(Boolean).join(", "),
    eta: fulfill === "collect"
      ? "Ready in about 3 hours"
      : [...new Set(plan.shipments.map((s) => s.eta))].join(" · "),
    parcels: plan.shipments.length,
    // "Sign-up gift: 2 free perfumes", when this order carries one.
    gift,
    // The order's own payment page, /pay/<token>.
    payToken,
  };

  // A transfer or WhatsApp order is the purchase, so Meta hears about it now; a
  // card order waits until Squad confirms the money (worker/payments.js).
  if (pay !== "card") {
    if (holdForMeta) c.executionCtx.waitUntil(sendMetaPurchase(c.env, no));
    c.executionCtx.waitUntil(sendTransferDetails(c.env, no, new URL(c.req.url).origin));
    return c.json({ order });
  }

  // Card orders hand off to Squad. If that hand-off fails there is nothing
  // for the shopper to pay against, so the order is stood down and its stock
  // goes straight back on the shelf rather than being held by a dead order.
  const init = await initializePayment(c.env, {
    no, total, email: (customer.email || "").trim(), customer: customer.name.trim(), phone: customer.phone.trim(),
  }, new URL(c.req.url).origin);
  if (init.error) {
    await releaseSignupPerk(db, no);
    await db.batch([
      db.prepare("UPDATE orders SET pay_status='failed', status='Cancelled', stock_released=1 WHERE no=?").bind(no),
      ...lines.map((l) =>
        db.prepare("UPDATE stock SET qty = qty + ? WHERE variant_id=? AND location_id=?")
          .bind(l.qty, l.variant.id, lineLocation.get(l.variant.id) || loc)
      ),
    ]);
    return c.json({ error: init.error }, 502);
  }
  return c.json({ order, payUrl: init.url });
});

// ---- The payment page, /pay/<token> ----
//
// The token is 160 random bits that only the buyer is given, so holding it is
// the proof, and there is nothing to sign in to or type. See worker/transfers.js.
const orderByToken = async (c) => {
  const token = String(c.req.param("token") || "");
  return /^[0-9a-f]{40}$/.test(token) ? c.env.DB.prepare("SELECT * FROM orders WHERE pay_token=?").bind(token).first() : null;
};
const viewOf = async (c, order) => payView(order, await getSettings(c.env.DB), { card: cardEnabled(c.env), email: emailConfig(c.env).connected });
const NO_ORDER = "We couldn't find that order. Check that you opened the full link from your email.";

shop.get("/pay/:token", async (c) => {
  const order = await orderByToken(c);
  if (!order) return c.json({ error: NO_ORDER }, 404);
  return c.json({ order: await viewOf(c, order) }, 200, { "cache-control": "no-store" });
});

shop.post("/pay/:token/claim", async (c) => {
  const order = await orderByToken(c);
  if (!order) return c.json({ error: NO_ORDER }, 404);
  const { name } = await c.req.json().catch(() => ({}));
  const r = await claimTransfer(c.env, order, { name });
  if (r.error) return c.json({ error: r.error }, r.status || 400);
  return c.json({ order: await viewOf(c, await orderByToken(c)) });
});

shop.post("/pay/:token/card", async (c) => {
  const order = await orderByToken(c);
  if (!order) return c.json({ error: NO_ORDER }, 404);
  const r = await resumePayment(c.env, order, new URL(c.req.url).origin);
  if (r.error) return c.json({ error: r.error }, 400);
  return c.json({ payUrl: r.url });
});

// Pay for an order that was placed but never settled — the card was declined,
// the tab was closed, or bank transfer turned out to be inconvenient. Proved
// the same way as order tracking: the number plus the contact used to order.
shop.post("/orders/:no/pay", async (c) => {
  const { contact } = await c.req.json().catch(() => ({}));
  const no = String(c.req.param("no") || "").trim().toUpperCase();
  const order = no && (await c.env.DB.prepare("SELECT * FROM orders WHERE no=?").bind(no).first());
  if (!order) return c.json({ error: "We couldn't find that order." }, 404);
  const key = normalizeContact(contact);
  if (!key || (key !== normalizeContact(order.phone) && key !== normalizeContact(order.email)))
    return c.json({ error: "Use the phone or email you ordered with." }, 403);
  const r = await resumePayment(c.env, order, new URL(c.req.url).origin);
  if (r.error) return c.json({ error: r.error }, 400);
  return c.json({ payUrl: r.url });
});

// The redirect leg. The shopper is back from Squad; the browser only tells
// us *which* order to ask about, and the gateway is asked directly whether it
// was actually paid for.
shop.get("/squad/verify", async (c) => {
  const r = await verifyPayment(c.env, String(c.req.query("order") || "").trim().toUpperCase());
  if (r.error) return c.json({ error: r.error }, r.status || 400);
  return c.json({ ok: true, paid: r.paid });
});

// The server-to-server leg — signed, and the one that arrives even when the
// shopper closes the tab on their bank's 3-D Secure page.
shop.post("/squad/webhook", async (c) => {
  const raw = await c.req.text();
  const r = await handleWebhook(c.env, raw, c.req.header("x-squad-encrypted-body"));
  return c.text(r.text, r.status);
});

// Guest order tracking: order number + the phone or email used.
shop.get("/orders/track", async (c) => {
  const no = String(c.req.query("no") || "").trim().toUpperCase();
  const contact = normalizeContact(c.req.query("contact"));
  const db = c.env.DB;
  const order = no && (await db.prepare("SELECT * FROM orders WHERE no=?").bind(no).first());
  // The contact is required, and a wrong one gets the same answer as a wrong
  // number: order numbers run in sequence, so anything that confirmed one
  // exists would let someone walk the shop's whole order book.
  const nope = () => c.json({ error: "We couldn't find that order — check the number, and use the phone or email you ordered with." }, 404);
  if (!order || !contact || (contact !== normalizeContact(order.phone) && contact !== normalizeContact(order.email))) return nope();
  const events = (await db.prepare("SELECT * FROM order_events WHERE order_no=? ORDER BY sort").bind(no).all()).results;
  // Orders placed before split shipments existed have no shipment rows — they
  // all shipped whole from fulfilled_from.
  const parcels = (await db.prepare(
    `SELECT s.location_id, s.ship_ngn, s.eta FROM order_shipments s WHERE s.order_no=? ORDER BY s.sort, s.id`
  ).bind(no).all()).results;
  const state = payState(order);
  // A reward this order earned. It exists only once the order is paid for, so
  // the tracking page is where a bank-transfer customer finds theirs — the
  // confirmation screen came and went before the money landed.
  const earned = await db
    .prepare("SELECT code, descr, expires_at FROM reward_codes WHERE earned_order_no=? AND status='Active'")
    .bind(no)
    .first();
  return c.json({
    no: order.no,
    reward: earned ? { code: earned.code, desc: earned.descr, expiresAt: earned.expires_at || "" } : null,
    status: state === "claimed" ? "Checking your transfer" : state === "awaiting" && order.status === "Processing" ? "Awaiting payment" : order.status,
    // Until it is paid, the way to its payment page — given only here, where
    // the contact has just been proved.
    payToken: state === "paid" ? "" : await payTokenFor(db, order),
    payState: state,
    payKey: isCardOrder(order) ? "card" : "transfer",
    payBy: state === "awaiting" ? dueLabel(order.pay_expires_at) : "",
    placed: displayDate(new Date(order.placed_at.replace(" ", "T") + "Z")),
    total: order.total,
    // Whether this order can still be paid for online, so the tracking page can
    // offer the button instead of leaving the shopper stranded.
    payable: state === "awaiting",
    eta: [...new Set(parcels.map((p) => p.eta).filter(Boolean))].join(" · "),
    parcels: parcels.length,
    steps: events.map((e) => ({ step: e.step, detail: e.detail, time: e.at || "", done: !!e.done, current: !!e.current })),
  });
});
