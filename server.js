const express = require("express");
const { barcodeCodesForProduct, barcodeMatches } = require("./barcode");
const foodIdentity = require("./food-order-identity");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const PDFDocument = require("pdfkit");
const QRCode = require("qrcode");
const { mealDisplayIndices } = require('./picking-display-order');
const { renderCrateLabelPdf } = require("./crate-label.js");
const { loadLocationIndex, findLocation } = require("./walkin-locations.js");
const { buildEssentialsShadow, essentialsTypeFor } = require("./essentials-shadow.js");
const { caseMapping, receiptLines, receiptKey, validateCaseAndUnit, adjustmentPlan, POS_STORE_LOCATIONS } = require("./essentials-pos-conversion.js");
const { createPosTokenProvider } = require("./shopify-pos-auth.js");
const { readConversionLedger, writeConversionLedger } = require("./retail-conversion-ledger.js");
const { catalogSearches, exactCatalogMatch } = require("./receiving-barcode-catalog.js");
const { remainingStopEtas, progressFromTripEnds } = require("./live-eta.js");
const { createDepartureDetector, routeForDeparture } = require("./automatic-route-start.js");
const {
  routeHasStarted,
  routeHasEtaPlan,
  knownDestination,
  censusDestination,
  firstTripEndNearStore,
  firstCompletedTripPassingStore,
  trackingCutoffAt,
} = require("./store-tracking-privacy.js");
const { createCompletionFulfillment, canonicalStore, backorderDecision, validBackorder, confirmedCaseLines, confirmedFoodLines, FOOD_SHIPMENT_VERSION } = require('./completion-fulfillment');
const {
  lineItemsForWorkflow,
  normalizePickingWorkflow,
  workflowCompletion,
  fullPickConfirmed,
  shouldStartNewPickingRecord,
} = require("./picking-workflow.js");
const {
  hasB2BSignal,
  hasUnmatchedB2BRouteIntent,
  normalizeOrderTags,
  selectB2BStop,
  thanksgivingCatchUpActive,
  localOrderVisible,
  completedOrderVisible,
  mergeRecentCompletedOrders,
} = require("./order-lifecycle.js");
const webpush = require("web-push");

// Railway rebuilds this service's container fresh on every deploy — any
// file written to the app's own directory does not survive that (this is
// exactly what wiped Lynbrook's picking progress on the 8/6/2026 deploy).
// /data is a persistent Volume mounted onto this service specifically so
// runtime state (picking progress, push subscriptions) survives deploys
// and restarts alike. Falls back to the app directory if that mount is
// ever missing (e.g. running locally without the volume) so the app
// still works — just without the durability.
const PERSISTENT_DIR = fs.existsSync("/data") ? "/data" : __dirname;
const completionFulfillment = createCompletionFulfillment({
  dir: PERSISTENT_DIR,
  durable: fs.existsSync('/data'),
  query: (query, variables) => shopifyGraphQL(query, variables, '2026-07'),
  foodShipmentReady,
  identityWritesEnabled:process.env.FOOD_IDENTITY_STABLE_WRITES_ENABLED==='true',
  legacyApproval:require('./legacy-food-review').config(process.env.FOOD_LEGACY_REVIEW_APPROVAL),
  legacyAliasQuery:posShopifyGraphQL,
  identityInventoryQuery:posShopifyGraphQL,
  async verifyIdentityDestination({store,line}){
    try{
      const locationId=await exactStoreLocation(store);
      if(locationId!==require('./store-fulfillment-policy').storePolicy(store).locationId)return false;
      const id=line.variant?.inventoryItem?.id;
      const {inventoryItem:stock}=await posShopifyGraphQL(require('./huntington-fulfillment-credit').STOCK_QUERY,{id,locationId});
      return stock?.id===id&&stock.sku===line.variant.sku&&stock.tracked===true&&
        Number.isSafeInteger(stock.inventoryLevel?.quantities?.find(q=>q.name==='available')?.quantity);
    }catch{return false;}
  },
});

// The crate label printer is black-ink-only (thermal) — no brand colors
// on the physical label, so "professional" has to come from real
// typography/layout/logo instead of color. This is the black-silhouette
// version of the logo (transparent PNG, solid black fill) made just for
// that — the color version lives at public/assets/logo.png for on-screen
// use, this one is print-safe.
const LOGO_BLACK_PATH = path.join(__dirname, "public", "assets", "logo-black.png");

// Same store-facing receiving-check app the ETA banner and van tracking
// point at — the crate label's QR code sends whoever receives the
// delivery straight to that store's receiving check, no need to already
// have it bookmarked.
const RECEIVING_APP_URL =
  process.env.RECEIVING_APP_URL || "https://hummusfit-receiving-production.up.railway.app";

async function foodShipmentReady() {
  if (!ESSENTIALS_SEPARATION_ENABLED || process.env.RECEIVING_AUTOMATION_ENABLED==='false') return false;
  try {
    const response=await fetch(new URL('/api/receiving-automation-health',RECEIVING_APP_URL),{
      cache:'no-store',signal:AbortSignal.timeout(5000)
    });
    if (!response.ok) return false;
    const health=await response.json();
    return health.foodShipmentVersion===FOOD_SHIPMENT_VERSION && health.foodShipmentStores===14 && health.foodShipmentReady===true &&
      (process.env.FOOD_IDENTITY_STABLE_WRITES_ENABLED!=='true'||health.foodIdentityVersion===foodIdentity.VERSION);
  } catch {
    return false;
  }
}

// The Essentials board and its operational picking split are gated
// independently. This lets the board remain visible in read-only mode while
// the separate scanner/printer workflow is installed and tested on a NETUM.
// Keep these files outside /public so express.static cannot bypass the route
// gate, and never enable separation until the two-printer bridge is installed.
const ESSENTIALS_ROUTE_BOARD_ENABLED =
  process.env.ESSENTIALS_ROUTE_BOARD_ENABLED === "true";
const ESSENTIALS_SEPARATION_ENABLED =
  process.env.ESSENTIALS_SEPARATION_ENABLED === "true";
const ESSENTIALS_PREVIEW_DIR = path.join(__dirname, "essentials-preview");

// Non-fridge supply items (paper goods, plastic goods, spoons, garbage
// bags, etc.) live on the other side of the building from the fridge/
// backstock area and will never appear in the blueprint lane feed — they
// sort dead last, after food items that just haven't been wired into the
// blueprint yet. This must run BEFORE an order's lineItems array is ever
// stored, since /api/picking-order, /api/picking-item, the packing slip,
// and the missing-items report all key picked/missing/note state purely
// by array position — sorting has to happen once, upstream, so every
// consumer sees the same stable index for the same item.
const SUPPLY_KEYWORDS = /\b(spoon|fork|knife|utensil|napkin|garbage bag|trash bag|paper|plastic|cup|lid|straw|sleeve|packaging|hoodie|apparel|gift card|crop hoodie)\b/i;
async function sortItemsForPicking(items) {
  const laneIndex = await loadLocationIndex();
  const withMeta = items.map((item) => ({
    item,
    location: findLocation(laneIndex, item.title),
    isSupply: SUPPLY_KEYWORDS.test(item.title),
  }));
  withMeta.sort((a, b) => {
    const tierA = a.location ? 0 : a.isSupply ? 2 : 1;
    const tierB = b.location ? 0 : b.isSupply ? 2 : 1;
    if (tierA !== tierB) return tierA - tierB;
    if (tierA === 0) {
      const ka = a.location.sortKey;
      const kb = b.location.sortKey;
      for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
        const av = ka[i] === undefined ? 0 : ka[i];
        const bv = kb[i] === undefined ? 0 : kb[i];
        if (av < bv) return -1;
        if (av > bv) return 1;
      }
      return 0;
    }
    return a.item.title.localeCompare(b.item.title);
  });
  return withMeta.map((m) => m.item);
}

// Real VAPID keypair for push notifications — the public one gets handed
// to the browser when it subscribes, the private one signs outgoing
// notifications server-side. These need to stay stable (don't
// regenerate them) or every existing subscriber's subscription breaks.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:ops@hummusfitmeals.com";
const VAPID_CONFIGURED = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (VAPID_CONFIGURED) webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

const SUBSCRIPTIONS_FILE = path.join(PERSISTENT_DIR, "push-subscriptions.json");
function loadSubscriptions() {
  try {
    return JSON.parse(fs.readFileSync(SUBSCRIPTIONS_FILE, "utf8"));
  } catch (e) {
    return [];
  }
}
function saveSubscriptions(subs) {
  fs.writeFileSync(SUBSCRIPTIONS_FILE, JSON.stringify(subs, null, 2));
}

// Sends one push notification to every subscribed device. If a specific
// subscription is no longer valid (uninstalled, permissions revoked),
// Web Push returns a 410/404 — clean those out automatically instead of
// letting the list quietly fill up with dead subscriptions.
async function sendPushToAll(payload) {
  if (!VAPID_CONFIGURED) return;
  const subs = loadSubscriptions();
  const stillValid = [];
  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload));
      stillValid.push(sub);
    } catch (err) {
      if (err.statusCode !== 410 && err.statusCode !== 404) {
        stillValid.push(sub); // keep it — might be a transient error, not a dead subscription
      }
    }
  }
  if (stillValid.length !== subs.length) saveSubscriptions(stillValid);
}

// Finds the largest font size (within a min/max range) that still fits
// the given text on a single line at the specified width — used so a
// short store name like "Islip" renders huge, while a longer one like
// "Lindenhurst" automatically steps down just enough to still fit on
// one line, without ever looking cramped or wrapping awkwardly.
function fitTextFontSize(doc, text, maxWidth, maxSize, minSize) {
  doc.font("Helvetica-Bold");
  let size = maxSize;
  doc.fontSize(size);
  while (size > minSize && doc.widthOfString(text) > maxWidth) {
    size -= 2;
    doc.fontSize(size);
  }
  return size;
}

const app = express();
// Native line proofs stay in the persistent server ledger, not the route UI.
app.set('json replacer',(key,value)=>['foodIdentityRefs','identityRefs'].includes(key)?undefined:value);
const PORT = 3000;
const DATA_FILE = path.join(PERSISTENT_DIR, "data.json");

// state.picking gets wiped every day at midnight so today's board
// starts clean — correct for day-to-day picking, but wrong for
// receiving checks, which legitimately might not happen until after
// midnight for a delivery that was picked the evening before. This
// separate file is NEVER touched by the daily reset, so a completed
// order's real picked data stays findable regardless of what day it
// currently is when someone actually checks it in.
const ARCHIVE_FILE = path.join(PERSISTENT_DIR, "completed-orders-archive.json");
function loadArchive() {
  try {
    return JSON.parse(fs.readFileSync(ARCHIVE_FILE, "utf8"));
  } catch (e) {
    return {};
  }
}
function saveArchive(archive) {
  fs.writeFileSync(ARCHIVE_FILE, JSON.stringify(archive, null, 2));
}
function archiveCompletedOrder(stopKey, record, order, essentialsRecord = null) {
  const archive = loadArchive();
  archive[stopKey] = {
    ...record,
    archivedAt: new Date().toISOString(),
    orderName: order.orderName,
    createdAt: order.createdAt,
    orderCount: order.orderCount || 1,
    orders: order.orders || [{ id: order.orderId, name: order.orderName, createdAt: order.createdAt }],
    isB2B: Boolean(order.isB2B),
    lineItems: order.lineItems,
    essentialsRecord: essentialsRecord ? JSON.parse(JSON.stringify(essentialsRecord)) : null,
    shopifyFulfilled: false,
  };
  saveArchive(archive);
}

function markArchivedOrderFulfilled(stopKey, orderId) {
  const archive = loadArchive();
  const archived = archive[stopKey];
  if (!archived || archived.orderId !== orderId) return;
  archived.shopifyFulfilled = true;
  archived.fulfilledAt = new Date().toISOString();
  saveArchive(archive);
}

function markArchivedStopDelivered(stopKey, deliveredAt) {
  const archive = loadArchive();
  const archived = archive[stopKey];
  if (!archived || !archived.completedAt) return false;
  archived.deliveryComplete = true;
  archived.deliveredAt = deliveredAt;
  saveArchive(archive);
  return true;
}

app.use(express.json());

// HF Logistics is the identity boundary for the operational boards. The
// signed handoff is deliberately short lived and is stored as an HttpOnly
// cookie, so drivers and pickers can work normally without exposing a shared
// password or a reusable API token to browser JavaScript.
const HF_LOGISTICS_HANDOFF_SECRET = process.env.HF_LOGISTICS_HANDOFF_SECRET || "";
const HF_LOGISTICS_COOKIE = "hf_logistics_access";

function decodeBase64Url(value) {
  return Buffer.from(String(value || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function parseCookies(req) {
  return String(req.get("cookie") || "").split(";").reduce((cookies, part) => {
    const separator = part.indexOf("=");
    if (separator < 0) return cookies;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key) cookies[key] = decodeURIComponent(value);
    return cookies;
  }, {});
}

function verifyLogisticsToken(token, requiredScope) {
  if (!HF_LOGISTICS_HANDOFF_SECRET || typeof token !== "string") return null;
  const separator = token.lastIndexOf(".");
  if (separator < 1) return null;
  const payloadPart = token.slice(0, separator);
  const signaturePart = token.slice(separator + 1);
  const expected = crypto.createHmac("sha256", HF_LOGISTICS_HANDOFF_SECRET).update(payloadPart).digest();
  const supplied = decodeBase64Url(signaturePart);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const payload = JSON.parse(decodeBase64Url(payloadPart).toString("utf8"));
    if (!payload.sub || !Number.isFinite(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    if (!Array.isArray(payload.scope) || !payload.scope.includes(requiredScope)) return null;
    return payload;
  } catch (error) {
    return null;
  }
}

function safeReturnPath(value) {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") ? value : "/";
}

app.get("/auth/hf-logistics", (req, res) => {
  const token = String(req.query.token || "");
  if (!HF_LOGISTICS_HANDOFF_SECRET) return res.status(503).send("Secure HF Logistics access is not configured.");
  if (!verifyLogisticsToken(token, "board.write")) return res.status(403).send("This HF Logistics access link is invalid or expired.");
  res.cookie(HF_LOGISTICS_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: 12 * 60 * 60 * 1000,
    path: "/",
  });
  res.redirect(302, safeReturnPath(req.query.returnTo));
});

function requireBoardWrite(req, res, next) {
  if (!HF_LOGISTICS_HANDOFF_SECRET) return res.status(503).json({ error: "Secure HF Logistics access is not configured" });
  const token = parseCookies(req)[HF_LOGISTICS_COOKIE];
  const identity = verifyLogisticsToken(token, "board.write");
  if (!identity) return res.status(401).json({ error: "Open this operational board from HF Logistics to make changes" });
  req.hfLogisticsIdentity = identity;
  next();
}

// Keep the daily driver and warehouse workflows usable from the standalone
// operational boards. Drivers have always used these pages at dispatch to
// select their assignment, create/start a route, and update each stop; those
// actions must not depend on first opening HF Logistics. Administrative
// actions (manual announcements and scoped/full resets) remain protected.
const PUBLIC_OPERATIONAL_POST_PATHS = new Set([
  "/api/push-subscribe",
  "/api/push-unsubscribe",
  "/api/assign",
  "/api/stop-status",
  "/api/stop-issue",
  "/api/optimize-route",
  "/api/start-route",
  "/api/picking-item",
  "/api/picking-case",
  "/api/picking-scan",
  "/api/picking-new-crate",
  "/api/picking-reopen-crate",
  "/api/picking-set-picker",
  "/api/picking-finish",
  "/api/picking-case-backorder",
  "/api/picking-retry-completion",
  "/api/picking-reopen",
  // This path has its own short-lived service-token check, not board access.
  "/api/essentials-pos-receipt",
  "/api/confirmed-line-receiving",
  "/api/receiving-barcode-lookup",
  "/api/receiving-adjustment-proof",
  "/api/store-flow-credit-proof",
  "/api/holbrook-flow-credit-proof",
  "/api/automatic-receiving-correction",
  // These have their own Receiving service token check, like the standard
  // correction endpoint. A browser board cookie must not gate the worker.
  "/api/verified-food-receiving-correction",
  "/api/verified-food-receiving-proof",
]);

app.use((req, res, next) => {
  if (
    req.method === "POST" &&
    req.path.startsWith("/api/") &&
    req.path !== "/api/reset-day" &&
    !PUBLIC_OPERATIONAL_POST_PATHS.has(req.path)
  ) {
    return requireBoardWrite(req, res, next);
  }
  next();
});

// ================= ROUTE DEFINITIONS =================
const HQ = {
  name: "Hummus Fit New HQ",
  address: "1800 Motor Pkwy, Islandia, NY 11749",
};

const ROUTES = [
  {
    id: "r1",
    name: "Route #1",
    time: "4:00 AM",
    vanSize: "Large (350)",
    stops: [
      { id: "r1-deer-park-v2", name: "Deer Park", address: "550 Commack Road, Unit B, Deer Park, NY" },
      { id: "r1-lindenhurst-v2", name: "Lindenhurst", address: "38 E Sunrise Hwy, Lindenhurst, NY" },
      { id: "r1-islip-v2", name: "Islip", address: "14 E Main St, East Islip, NY" },
    ],
  },
  {
    id: "r2",
    name: "Route #2",
    time: "After Route #1",
    vanSize: "Large (350)",
    stops: [
      { id: "r2-lynbrook-v2", name: "Lynbrook", address: "433 Sunrise Highway, Lynbrook, NY" },
      { id: "r2-island-park-v2", name: "Island Park", address: "4587 Austin Blvd, Island Park, NY" },
      { id: "r2-bellmore-v2", name: "Bellmore", address: "2060 Bellmore Ave, Bellmore, NY" },
      { id: "r2-ozone-park-v2", name: "Ozone Park", brand: "Natural Body", address: "135-26 Crossbay Blvd, Ozone Park, NY 11417", deliveryDays: [1, 3, 5] },
    ],
  },
  {
    id: "r3",
    name: "Route #3",
    time: "8:00 AM",
    vanSize: "Small",
    stops: [
      { id: "r3-woodbury-v2", name: "Woodbury", address: "150 Woodbury Road, Woodbury, NY" },
      { id: "r3-total-nutrition-syosset", name: "Total Nutrition Syosset", address: "235 Robbins Ln, Syosset, NY 11791", deliveryDays: [2, 4] },
      { id: "r3-huntington-v2", name: "Huntington", address: "281 Walt Whitman Road, Huntington Station, NY" },
      { id: "r3-farmingdale-v2", name: "Farmingdale", address: "101 Fulton Street, Farmingdale, NY" },
      { id: "r3-hicksville-v2", name: "Hicksville", brand: "Natural Body", address: "1040 S Broadway, Hicksville, NY 11801", deliveryDays: [1, 3, 5] },
    ],
  },
  {
    id: "r4",
    name: "Route #4",
    time: "8:00 AM",
    vanSize: "Any",
    responsibleDriver: "Berke or Hazar",
    fixedStopOrder: true,
    dutySummary: "Deliver Crunch Fitness, Selden, Miller Place, and Lake Grove in that order, then return to Islandia HQ.",
    stops: [
      { id: "r4-crunch-fitness", name: "Crunch Fitness", address: "3174 Middle Country Rd, Lake Grove, NY 11755" },
      { id: "r4-1", name: "Selden", address: "680 Middle Country Rd, Selden, NY" },
      { id: "r4-2", name: "Miller Place", address: "451 Route 25A, Miller Place, NY" },
      { id: "r5-lake-grove-v2", name: "Lake Grove", address: "2810 Middle Country Rd, Lake Grove, NY", instruction: "Drop off Lake Grove's order." },
    ],
  },
  {
    id: "r5",
    name: "Route #5",
    time: "8:00 AM",
    vanSize: "Any",
    responsibleDriver: "Richie",
    defaultDriver: "Chavez, Richy C",
    dutySummary: "Deliver Ronkonkoma, then Holbrook.",
    stops: [
      { id: "r5-ronkonkoma-v2", name: "Ronkonkoma", address: "200 Ronkonkoma Ave, Ronkonkoma, NY", instruction: "Product drop-off." },
      { id: "r5-holbrook-v2", name: "Holbrook", address: "1066 Main Street, Holbrook, NY", instruction: "Product drop-off." },
    ],
  },
];

// Out-of-state / B2B routes — same exact structure as local ROUTES
// above, plus a `day` field (0=Sun..6=Sat, matching JS Date.getDay())
// since these run weekly on specific days rather than every day. The
// stop order here is Tony's own already-finalized sequence — Create
// Route for these builds the Google Maps link using THIS order rather
// than letting Google re-optimize it, since the planning is already done.
const B2B_ROUTES = [
  {
    id: "b2b-mon-v1",
    day: 1,
    name: "Monday — Van 1",
    van: "Van 1",
    miles: 241,
    baseShiftHours: 7.2,
    stops: [
      { id: "b2b-mon-v1-1", name: "Harrison", address: "229 Harrison Ave, Harrison, NY 10528" },
      { id: "b2b-mon-v1-2", name: "Brookfield", address: "540 Federal Rd Unit 2B, Brookfield, CT 06804" },
      { id: "b2b-mon-v1-poughkeepsie", name: "Poughkeepsie", address: "540 Federal Rd Unit 2B, Brookfield, CT 06804", exactStoreOrderOnly: true },
      // Fishkill isn't a separate physical drop — same owner as
      // Brookfield, dropped at the same address, and relayed onward by
      // the Brookfield owner himself. Same address on purpose (no real
      // extra driving happens), but its own stop entry so its orders
      // get matched, picked, and labeled completely separately.
      { id: "b2b-mon-v1-2b", name: "Fishkill", address: "540 Federal Rd Unit 2B, Brookfield, CT 06804" },
      { id: "b2b-mon-v1-3", name: "Carmel", address: "51 Gleneida Ave, Carmel Hamlet, NY 10512" },
      { id: "b2b-mon-v1-4", name: "Yorktown", address: "1420 E Main St, Shrub Oak, NY 10588" },
      // Nourish'd moved off Monday (8/12/2026, Tony) — they now get
      // Tuesday + Thursday deliveries instead. See b2b-tue-v2 and
      // b2b-thu-v1 below.
    ],
  },
  {
    id: "b2b-mon-v2",
    day: 1,
    name: "Monday — Van 2",
    van: "Van 2",
    miles: 393,
    baseShiftHours: 9.9,
    stops: [
      { id: "b2b-mon-v2-1", name: "Rochelle", address: "5 W Passaic St #1b, Rochelle Park, NJ 07662" },
      { id: "b2b-mon-v2-2", name: "PWRBLD Philadelphia", address: "1 S Broad St, Philadelphia, PA 19107" },
      { id: "b2b-mon-v2-3", name: "Ares Philadelphia", address: "3354 Grant Ave, Philadelphia, PA 19114" },
      { id: "b2b-mon-v2-4", name: "Ares Hamilton", address: "1061 White Horse Ave, Hamilton Township, NJ 08610" },
    ],
  },
  {
    id: "b2b-tue-v1",
    day: 2,
    name: "Tuesday — Van 1",
    van: "Van 1",
    miles: 440,
    baseShiftHours: 9.4,
    stops: [
      { id: "b2b-tue-v1-1", name: "Wyomissing", address: "92 Commerce Dr, Wyomissing, PA 19610" },
      { id: "b2b-tue-v1-2", name: "Bethlehem", address: "2134 W Union Blvd, Bethlehem, PA 18018" },
    ],
  },
  {
    id: "b2b-tue-v2",
    day: 2,
    name: "Tuesday — Van 2",
    van: "Van 2",
    miles: 268,
    baseShiftHours: 7.3,
    stops: [
      { id: "b2b-tue-v2-1", name: "Meriden", address: "477 S Broad St Ste 8, Meriden, CT 06451" },
      { id: "b2b-tue-v2-2", name: "Orange", address: "297 Boston Post Rd #14, Orange, CT 06477" },
      { id: "b2b-tue-v2-3", name: "Shelton", address: "890 Bridgeport Ave Ste 14, Shelton, CT 06484" },
      // NOTE: Fairfield's zip code was not provided — address works for
      // Google Maps as-is, but worth adding the zip if you have it handy.
      { id: "b2b-tue-v2-4", name: "Fairfield", address: "2465 Black Rock Tpke Unit D, Fairfield, CT" },
      { id: "b2b-tue-v2-5", name: "Nourish'd", address: "91 High Ridge Rd, Stamford, CT 06905" },
    ],
  },
  {
    id: "b2b-wed-v1",
    day: 3,
    name: "Wednesday — Van 1",
    van: "Van 1",
    miles: 450,
    baseShiftHours: 10.7,
    stops: [
      { id: "b2b-wed-v1-1", name: "New Castle", address: "71 Industrial Blvd, New Castle, DE 19720" },
      { id: "b2b-wed-v1-2", name: "Ares Sewell", address: "508 Hurffville - Cross Keys Rd, Sewell, NJ 08080" },
      { id: "b2b-wed-v1-3", name: "King of Gains", address: "2501 US-130 Ste 4, Cinnaminson, NJ 08077" },
      { id: "b2b-wed-v1-4", name: "Ares Mt Laurel", address: "4309 Dearborn Cir, Mt Laurel Township, NJ 08054" },
    ],
  },
  {
    id: "b2b-thu-v1",
    day: 4,
    name: "Thursday — Van 1",
    van: "Van 1",
    miles: 235,
    baseShiftHours: 6.6,
    stops: [
      { id: "b2b-thu-v1-1", name: "Harrison", address: "229 Harrison Ave, Harrison, NY 10528" },
      { id: "b2b-thu-v1-2", name: "Brookfield", address: "540 Federal Rd Unit 2B, Brookfield, CT 06804" },
      { id: "b2b-thu-v1-poughkeepsie", name: "Poughkeepsie", address: "540 Federal Rd Unit 2B, Brookfield, CT 06804", exactStoreOrderOnly: true },
      { id: "b2b-thu-v1-2b", name: "Fishkill", address: "540 Federal Rd Unit 2B, Brookfield, CT 06804" },
      { id: "b2b-thu-v1-3", name: "Carmel", address: "51 Gleneida Ave, Carmel Hamlet, NY 10512" },
      { id: "b2b-thu-v1-4", name: "Yorktown", address: "1420 E Main St, Shrub Oak, NY 10588" },
    ],
  },
  {
    // Added 8/17/2026 (Tony, with the full written schedule) — Nourish'd's
    // Tuesday+Thursday delivery isn't a stop tacked onto the existing
    // Thursday NY/CT route (that was wrong, corrected same day) — it's a
    // second full Thursday route, same driver/stop pattern as Tuesday's
    // Van 2 run.
    id: "b2b-thu-v2",
    day: 4,
    name: "Thursday — Van 2",
    van: "Van 2",
    miles: 268,
    baseShiftHours: 7.3,
    stops: [
      { id: "b2b-thu-v2-1", name: "Meriden", address: "477 S Broad St Ste 8, Meriden, CT 06451" },
      { id: "b2b-thu-v2-2", name: "Orange", address: "297 Boston Post Rd #14, Orange, CT 06477" },
      { id: "b2b-thu-v2-3", name: "Shelton", address: "890 Bridgeport Ave Ste 14, Shelton, CT 06484" },
      { id: "b2b-thu-v2-4", name: "Fairfield", address: "2465 Black Rock Tpke Unit D, Fairfield, CT" },
      { id: "b2b-thu-v2-5", name: "Nourish'd", address: "91 High Ridge Rd, Stamford, CT 06905" },
    ],
  },
  // b2b-fri-v1 (the Friday CT route: Meriden/Orange/Shelton/Fairfield)
  // removed entirely 8/17/2026 — Tony's written schedule confirms Friday
  // only runs one van (Van 2, below). This resolves the open question
  // from the last deploy about whether Nourish'd should stay on Friday —
  // the whole route it was on doesn't run Fridays anymore.
  {
    id: "b2b-fri-v2",
    day: 5,
    name: "Friday — Van 2",
    van: "Van 2",
    miles: 409,
    baseShiftHours: 9.6,
    stops: [
      { id: "b2b-fri-v2-1", name: "Rochelle", address: "5 W Passaic St #1b, Rochelle Park, NJ 07662" },
      { id: "b2b-fri-v2-2", name: "PWRBLD KOP", address: "167 Town Center Rd, King of Prussia, PA 19406" },
      // Added 8/12/2026 (Tony) — new customer, Friday delivery. Placed on
      // Van 2 (the PA/NJ route) rather than Van 1 (all-Connecticut route)
      // because East Norriton Township is a few miles from King of
      // Prussia/Norristown — same metro area as PWRBLD KOP, nothing like
      // Van 1's Meriden/Orange/Shelton/Fairfield CT stops. Sequenced right
      // after PWRBLD KOP since they're effectively neighbors.
      { id: "b2b-fri-v2-2b", name: "Powerhouse East Norriton", address: "2704 Dekalb Pike, East Norriton Township, PA 19401" },
      { id: "b2b-fri-v2-3", name: "PWRBLD Warrington", address: "1661 Easton Rd Unit C-1, Warrington, PA 18976" },
    ],
  },
];

// The only tags that should ever be treated as a delivery stop are ones
// that match a real stop name from the routes above. Without this check,
// ANY customer tag (marketing tags, campaign names, dates, whatever else
// gets tagged on a customer for unrelated reasons) would incorrectly show
// up as a "stop" with a lit order pill.
//
// This is a Map (not just a Set) so each valid stop can also carry
// metadata — right now just whether it's an out-of-state/B2B stop, which
// the picking screen uses to flip into a completely different visual
// theme so pickers can't mistake one for a local order.
const VALID_STOP_NAMES = new Map();
ROUTES.concat(B2B_ROUTES).forEach((route) => {
  route.stops.filter((s) => !s.isServiceStop).forEach((s) => {
    const key = s.name.toLowerCase();
    const existing = VALID_STOP_NAMES.get(key);
    const isB2B = Boolean(s.isB2B) || route.day !== undefined;
    const deliveryDays = isB2B
      ? Array.from(new Set([...(existing?.deliveryDays || []), route.day])).sort()
      : s.deliveryDays || null;
    VALID_STOP_NAMES.set(key, { isB2B, deliveryDays });
  });
});

// order objects only carry the Shopify order name (like "#123"), not the
// stop's real display name — this maps the lowercase key used internally
// back to how it should actually be shown (e.g. "harrison" -> "Harrison").
const STOP_DISPLAY_NAME = new Map(
  ROUTES.concat(B2B_ROUTES).flatMap((route) => route.stops.filter((s) => !s.isServiceStop).map((s) => [s.name.toLowerCase(), s.name]))
);

function isStopScheduledToday(stopMeta, now = new Date()) {
  if (!stopMeta || !stopMeta.deliveryDays) return true; // no schedule set = every day
  // Visible on the actual delivery day (dispatch still needs to assign a
  // van/driver and see it on the route that day) AND on the day BEFORE —
  // picking happens a day ahead of delivery (order comes in, gets picked
  // same day, goes out the next morning), so a stop needs to be reachable
  // on its ORDER day too, not just its delivery day, or there's no way to
  // get to its picking list until it's already too late to matter. Hidden
  // the rest of the week, when nothing is actually happening for it.
  const todayDow = getEasternWeekday(now);
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const tomorrowDow = getEasternWeekday(tomorrow);
  return stopMeta.deliveryDays.includes(todayDow) || stopMeta.deliveryDays.includes(tomorrowDow);
}

// Bouncie is the fleet source of truth. These are the exact current
// nicknames and stable device identifiers returned by its API. The live
// dropdowns refresh from /api/van-status; this list is the safe fallback
// if Bouncie is temporarily unavailable.
const BOUNCIE_FLEET = [
  { name: "#1 Mercedes Blue", imei: "352602116154938" },
  { name: "#3 Mercedes Small2", imei: "352602116156370" },
  { name: "#2 Mercedes Small", imei: "862255068841805" },
  { name: "#6 Black Ford", imei: "864486067680666" },
  { name: "#9 Transit 350 - (1)", imei: "865612072243575" },
  { name: "#7 White Mercedes", imei: "865612072353903" },
  { name: "#8 2016 Ford Transit", imei: "866016061363304" },
  { name: "#4 Mercedes Orange", imei: "866392061981985" },
  { name: "Ram", imei: "866392062048891" },
  // Keep the stable live Bouncie identifier in the dispatch fallback so a
  // temporary API failure cannot make this van disappear from route selectors.
  { name: "#5 White Ford Transit", imei: "865612075691275" },
];

const FLEET = BOUNCIE_FLEET.map((vehicle) => vehicle.name);
const VAN_TO_BOUNCIE_IMEI = Object.fromEntries(
  BOUNCIE_FLEET.map((vehicle) => [vehicle.name, vehicle.imei])
);

function normalizeVehicleName(value) {
  return String(value || "").normalize("NFKC").replace(/\s+/g, " ").trim();
}

const LEGACY_VEHICLE_ALIASES = new Map(
  Object.entries({
    "2022 RAM Promaster 1500": "Ram",
    "2016 FORD Transit": "#8 2016 Ford Transit",
    "Small Diesel 2 — Mercedes Sprinter": "#3 Mercedes Small2",
    "Mercedes Big Muffin — Sprinter": "#4 Mercedes Orange",
    "Mercedes Small 3 — Sprinter": "#2 Mercedes Small",
    "Buffin Tow Truck — Sprinter": "#1 Mercedes Blue",
    "Transit 350 (1)": "#9 Transit 350 - (1)",
    "Big White — Sprinter": "#7 White Mercedes",
    "Ford Transit 3": "#6 Black Ford",
    "Darian — Ford Transit": "#5 White Ford Transit",
  }).map(([oldName, newName]) => [normalizeVehicleName(oldName), newName])
);

function canonicalVehicleName(value) {
  const normalized = normalizeVehicleName(value);
  if (!normalized) return "";
  const liveMatch = FLEET.find((name) => normalizeVehicleName(name) === normalized);
  return liveMatch || LEGACY_VEHICLE_ALIASES.get(normalized) || normalized;
}

const DRIVERS = [
  "Chavez, Richy C",
  "Flores Morales, Carlos E",
  "Kaba, Berke",
  "Soto, Daniel U",
  "Tanglay, Serol",
  "Hazar Kutuk",
  "Melih Derinalp",
];

// Warehouse/fridge crew who are authorized to identify themselves as
// the active picker. Keep this separate from the driver roster: being
// assigned a delivery route does not automatically make someone a picker.
const PICKERS = [
  "Chavez, Richy C",
  "Kaba, Berke",
  "Soto, Daniel U",
  "Hazar Kutuk",
  "Alper",
  "Ufuk",
];

app.get("/api/picking-roster", (_req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.json({ pickers: PICKERS });
});

// Maps a picker's name to their headshot file under /public/headshots/.
// Anyone not listed here just falls back to an initials avatar on the
// frontend — so this works today with zero photos on file, and each
// name upgrades to a real photo the moment one gets added here.
const PICKER_PHOTOS = {
  "Hazar Kutuk": "/headshots/hazar-kutuk.png",
};

function pickerPhotoFor(name) {
  return PICKER_PHOTOS[name] || null;
}

// Employee names come in two formats — "Hazar Kutuk" or "Chavez, Richy
// C" (Last, First Middle) — this pulls out just the first name either
// way, for a friendlier "Look who picked your order!" caption.
function firstNameOf(fullName) {
  if (fullName.includes(",")) {
    const afterComma = fullName.split(",")[1].trim();
    return afterComma.split(/\s+/)[0];
  }
  return fullName.split(/\s+/)[0];
}

const FLEET_TRACKER_URL = "https://fleet.myhummusfit.com";
const STORE_TRACKING_SECRET = process.env.STORE_TRACKING_SECRET || "";

// How long a driver realistically needs to unload at each stop before
// continuing to the next one — used to make ETAs actually accurate
// instead of just chaining raw drive times back to back. Adjust here if
// 18 minutes isn't the right number for your stops.
const UNLOAD_MINUTES_PER_STOP = 18;
const STORE_TRACKING_GRACE_MS = 20 * 1000;

function signRouteTrackingToken(routeId, imei) {
  if (!STORE_TRACKING_SECRET) return null;
  const payloadPart = Buffer.from(JSON.stringify({
    v: 1,
    scope: "route.vehicle.track",
    routeId,
    imei,
    exp: Math.floor(Date.now() / 1000) + (12 * 60 * 60),
  }), "utf8").toString("base64url");
  const signature = crypto.createHmac("sha256", STORE_TRACKING_SECRET).update(payloadPart).digest("base64url");
  return `${payloadPart}.${signature}`;
}

// ================= DAY / STATE PERSISTENCE =================
function todayEasternFor(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}
function todayEastern() {
  return todayEasternFor(new Date());
}

// 0=Sunday, 1=Monday ... 6=Saturday, matching JS Date.getDay() convention,
// but computed in Eastern time regardless of what timezone the server
// itself runs in.
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function getEasternWeekday(now = new Date()) {
  const short = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
  }).format(now);
  return WEEKDAY_NAMES.indexOf(short);
}

function getStartOfDayEastern(now = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = fmt.formatToParts(now).reduce((acc, p) => {
    acc[p.type] = p.value;
    return acc;
  }, {});
  const hour = parseInt(parts.hour, 10) % 24;
  const ms =
    (hour * 3600 + parseInt(parts.minute, 10) * 60 + parseInt(parts.second, 10)) *
      1000 +
    now.getMilliseconds();
  return new Date(now.getTime() - ms);
}

// Stores normally order 12:00 PM – 11:00 PM Eastern for NEXT-DAY delivery.
// The relevant operational window depends on what time it is right now:
//   - Before noon ET  -> yesterday's 12pm-11pm window (routes running
//     THIS morning are fulfilling those orders)
//   - Noon or later    -> today's 12pm-11pm window, live, as tomorrow's
//     orders come in
// This window still controls daily route state and the status display. It
// must not be used to decide whether an order needs picking: Shopify's
// fulfillment state is authoritative for that. Otherwise an unfulfilled
// order placed outside the narrow window silently disappears from the
// store board even though the warehouse still owes it.
const HOUR_MS = 3600 * 1000;
function getOrderWindowEastern(now = new Date()) {
  const startOfTodayET = getStartOfDayEastern(now);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour12: false,
    hour: "2-digit",
  });
  const hour = parseInt(fmt.format(now), 10) % 24;

  let windowStart, windowEnd;
  if (hour >= 12) {
    windowStart = new Date(startOfTodayET.getTime() + 12 * HOUR_MS);
    windowEnd = new Date(startOfTodayET.getTime() + 23 * HOUR_MS);
  } else {
    windowStart = new Date(startOfTodayET.getTime() - 12 * HOUR_MS);
    windowEnd = new Date(startOfTodayET.getTime() - 1 * HOUR_MS);
  }
  return { windowStart, windowEnd, isOpen: now >= windowStart && now <= windowEnd };
}

function defaultState() {
  return {
    day: todayEastern(),
    assignments: Object.fromEntries(
      ROUTES.filter((route) => route.defaultDriver).map((route) => [
        route.id,
        { van: "", driver: route.defaultDriver },
      ])
    ),
    stopStatus: {},
    routeMeta: {},
    picking: {},
    essentialsPicking: {},
    deliveryWindowStart: getOrderWindowEastern(new Date()).windowStart.toISOString(),
    b2bLastResetDate: {},
  };
}

function loadState() {
  try {
    const state = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    if (state.day !== todayEastern()) {
      // Used to return a brand-new defaultState() here — wiping
      // EVERYTHING (including state.picking) the instant the calendar
      // date ticked over at midnight ET. Stores order 12pm-11pm ET for
      // NEXT-day delivery and picking realistically runs well past
      // midnight on busy nights, so this was nuking in-progress AND
      // fully-completed picking work out from under whoever was mid-shift
      // (confirmed root cause of routes/picklists "randomly disappearing"
      // — 8/12/2026). state.picking doesn't need protecting here on
      // purpose: it already self-heals per-order via the orderId check in
      // getPickingRecord, exactly like the comment below explains for the
      // deliveryWindowStart/b2bLastResetDate resets. So this now only
      // bumps the bookkeeping date forward — the two mechanisms below
      // (deliveryWindowStart for local, b2bLastResetDate for B2B) are
      // what actually decide when assignments/stopStatus/routeMeta reset,
      // each on its own correct schedule.
      state.day = todayEastern();
    }
    if (!state.assignments) state.assignments = {}; // migrate older saved state
    if (!state.routeMeta) state.routeMeta = {}; // migrate older saved state
    if (!state.picking) state.picking = {}; // migrate older saved state
    if (!state.essentialsPicking) state.essentialsPicking = {}; // migrate older saved state
    if (!state.b2bLastResetDate) state.b2bLastResetDate = {}; // migrate older saved state

    let fleetChanged = false;
    Object.values(state.assignments).forEach((assignment) => {
      if (!assignment || !assignment.van) return;
      const canonical = canonicalVehicleName(assignment.van);
      if (canonical !== assignment.van) {
        assignment.van = canonical;
        fleetChanged = true;
      }
    });

    const b2bRouteIds = new Set(B2B_ROUTES.map((r) => r.id));

    // Delivery-side state (which van/driver is assigned, whether a route
    // has been started, live ETAs) only makes sense for whichever order
    // window is currently active. Without this, a route started at
    // 7:32am for this morning's deliveries would still show as "Live"
    // hours later even after the order window flips at noon and a
    // completely different set of orders/routes is being prepped —
    // exactly the stale-state bug this fixes. Picking records aren't
    // touched here since they already self-heal per-order via the
    // orderId check in getPickingRecord.
    //
    // This ONLY applies to local routes. B2B routes run 9-11+ hours and
    // are scheduled by day of week, not by this same-day noon window —
    // a Wednesday route starting at 4am could still be on the road well
    // past noon, and this reset would wipe its "Live" status, van, and
    // driver mid-route if it applied there too. B2B gets its own reset
    // below instead.
    const currentWindowStart = getOrderWindowEastern(new Date()).windowStart.toISOString();
    if (state.deliveryWindowStart !== currentWindowStart) {
      ROUTES.forEach((route) => {
        delete state.assignments[route.id];
        delete state.stopStatus[route.id]; // Remove any legacy route-keyed entry.
        // Stop progress is keyed by stop ID, not route ID. Otherwise a prior
        // delivery can keep showing "picked" after the new window begins.
        route.stops.forEach((stop) => { delete state.stopStatus[stop.id]; });
        delete state.routeMeta[route.id];
      });
      ROUTES.filter((route) => route.defaultDriver).forEach((route) => {
        state.assignments[route.id] = { van: "", driver: route.defaultDriver };
      });
      state.deliveryWindowStart = currentWindowStart;
      saveState(state);
    }

    // B2B: reset each route's own state once per calendar day, on its
    // own schedule — not tied to local's noon boundary at all. A route
    // only clears when today is genuinely a new day compared to the
    // last time THAT SPECIFIC route was reset, so a long-running route
    // that started this morning stays intact all day regardless of
    // local's order window flipping underneath it.
    const todayDateStr = todayEastern();
    let b2bChanged = false;
    b2bRouteIds.forEach((id) => {
      const route = B2B_ROUTES.find((r) => r.id === id);
      if (!route) return;
      // Always compare against the date of this route's CURRENT-OR-NEXT
      // scheduled occurrence (never a past one). This is what lets
      // someone assign a van/driver a day or two ahead of time — the
      // marker doesn't change again until that occurrence has actually
      // happened and passed, so an early assignment made Tuesday for a
      // Wednesday route survives all the way through Wednesday, and
      // only clears once Thursday confirms that cycle is over.
      const now = new Date();
      const todayDow = getEasternWeekday(now);
      const daysUntilNext = (route.day - todayDow + 7) % 7;
      const occurrenceDate = new Date(now);
      occurrenceDate.setDate(occurrenceDate.getDate() + daysUntilNext);
      const occurrenceDateStr = todayEasternFor(occurrenceDate);
      if (state.b2bLastResetDate[id] !== occurrenceDateStr) {
        delete state.assignments[id];
        delete state.stopStatus[id]; // Remove any legacy route-keyed entry.
        route.stops.forEach((stop) => { delete state.stopStatus[stop.id]; });
        delete state.routeMeta[id];
        state.b2bLastResetDate[id] = occurrenceDateStr;
        b2bChanged = true;
      }
    });
    if (b2bChanged || fleetChanged) saveState(state);

    return state;
  } catch (e) {
    return defaultState();
  }
}
function saveState(state) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
}

app.get("/api/push-vapid-key", (req, res) => {
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});
app.post("/api/push-subscribe", (req, res) => {
  const subscription = req.body;
  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ error: "Invalid subscription" });
  }
  const subs = loadSubscriptions();
  // Same device subscribing again (browser can rotate the endpoint) —
  // replace rather than duplicate.
  const deduped = subs.filter((s) => s.endpoint !== subscription.endpoint);
  deduped.push(subscription);
  saveSubscriptions(deduped);
  res.json({ ok: true });
});
app.post("/api/push-unsubscribe", (req, res) => {
  const { endpoint } = req.body;
  const subs = loadSubscriptions().filter((s) => s.endpoint !== endpoint);
  saveSubscriptions(subs);
  res.json({ ok: true });
});
// Only Tony should be able to broadcast an announcement to every
// subscribed device. This is a small internal tool with no login
// system at all, so a shared PIN is the practical middle ground —
// but it's checked here, server-side, not just hidden in the UI,
// so it can't be bypassed by anyone calling the endpoint directly.
const ANNOUNCEMENT_ADMIN_PIN = "9310";

app.post("/api/push-send-manual", async (req, res) => {
  const { title, body, pin } = req.body;
  if (pin !== ANNOUNCEMENT_ADMIN_PIN) {
    return res.status(403).json({ error: "Incorrect PIN" });
  }
  if (!title || !body) {
    return res.status(400).json({ error: "title and body are both required" });
  }
  const subscriberCount = loadSubscriptions().length;
  await sendPushToAll({ title: title.trim(), body: body.trim(), icon: "/icon-192.png", url: "/" });
  res.json({ ok: true, sentTo: subscriberCount });
});

// Walks the whole product catalog and flags every variant with both a
// blank barcode and blank SKU. A real Shopify barcode is preferred, with
// SKU retained as the backwards-compatible fallback, so this is the list that
// hit the "no barcode on file" fallback and need to be picked
// manually instead of scanned.
let skuCoverageCache = { fetchedAt: 0, missing: [], totalVariants: 0 };
async function fetchSkuCoverage() {
  const now = Date.now();
  if (now - skuCoverageCache.fetchedAt < 5 * 60 * 1000) return skuCoverageCache;

  let missing = [];
  let totalVariants = 0;
  let cursor = null;
  let hasNextPage = true;

  while (hasNextPage) {
    const query = `
      query($cursor: String) {
        products(first: 50, after: $cursor) {
          edges {
            cursor
            node {
              title
              status
              variants(first: 20) {
                edges { node { title sku barcode } }
              }
            }
          }
          pageInfo { hasNextPage }
        }
      }
    `;
    const data = await shopifyGraphQL(query, { cursor });
    const edges = data.products.edges;
    edges.forEach((e) => {
      const product = e.node;
      if (product.status !== "ACTIVE") return; // skip archived/draft products — not relevant to today's picking
      product.variants.edges.forEach((ve) => {
        totalVariants++;
        const variant = ve.node;
        const hasRealVariant = variant.title && variant.title.toLowerCase() !== "default title";
        if (!(variant.sku || "").trim() && !(variant.barcode || "").trim()) {
          missing.push({
            title: hasRealVariant ? `${product.title} — ${variant.title}` : product.title,
          });
        }
      });
    });
    hasNextPage = data.products.pageInfo.hasNextPage;
    cursor = edges.length ? edges[edges.length - 1].cursor : null;
    if (!edges.length) break;
  }

  skuCoverageCache = { fetchedAt: now, missing, totalVariants };
  return skuCoverageCache;
}
app.get("/api/sku-coverage", async (req, res) => {
  try {
    const result = await fetchSkuCoverage();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Read-only receiving manifest: current local delivery, exact completed
// snapshot, or independently verified shipping plus saved physical scans.
app.get("/api/picked-summary/:stopName", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const key = pickingKeyFor(decodeURIComponent(req.params.stopName));
    const cache = await fetchTodaysStopOrders();
    const order = cache.byStopName[key];
    const state = loadState();
    const store=Object.keys(POS_STORE_LOCATIONS).find(name=>name.toLowerCase()===key);
    const {selectReceivingDelivery,deliveryDate}=require('./receiving-selection');
    const archived=loadArchive()[key];
    let selected=selectReceivingDelivery({order,liveRecord:state.picking[key],essentialsRecord:state.essentialsPicking?.[key],archive:archived,localStore:Boolean(store),separationEnabled:ESSENTIALS_SEPARATION_ENABLED});
    if(store){
      const {automaticFulfilledDelivery}=require('./fulfilled-pick-recovery');
      selected=await automaticFulfilledDelivery({selected,store,
        records:{picking:state.picking[key],essentials:state.essentialsPicking?.[key]},
        separationEnabled:ESSENTIALS_SEPARATION_ENABLED,query:shopifyGraphQL,
        onError:error=>console.log('[receiving-delivery] '+key+': '+error.message)});
    }
    if(!selected)return res.status(409).json({code:'current_delivery_unavailable',error:'Today’s delivery is not yet verified for receiving. This page will check again automatically. Contact logistics if the delivery has already arrived.'});
    const {record,source,essentialsRecord}=selected;
    const shipment = store ? completionFulfillment.status(store,source.orderId) : null;
    const draftAccess = shipment?.status==='needs_review' && req.get('X-HF-Receiving-Review-Draft')==='v1'
      ? verifyLogisticsToken(String(req.get('authorization')||'').replace(/^Bearer /,''),'receiving.review.read') : null;
    const reviewDraft = draftAccess?.sub==='hummusfit-receiving' && draftAccess.store===store &&
      require('./receiving-review-draft').allowReviewDraft({
        store, source, record, shipment, header:req.get('X-HF-Receiving-Review-Draft')
      }) && req.get('X-HF-Receiving-Food-Shipment')===FOOD_SHIPMENT_VERSION;
    if (shipment?.foodShipmentVersion && (req.get('X-HF-Receiving-Food-Shipment')!==FOOD_SHIPMENT_VERSION || (!shipment.verifiedAt && !reviewDraft))) {
      return res.status(409).json({code:'current_delivery_unavailable',error:'Receiving is waiting for the compatible service and verified Shopify shipment.'});
    }
    const orderName=source.orderName,isB2B=Boolean(source.isB2B),lineItems=source.lineItems;

    const items = lineItems.map((item, idx) => {
      const essentialsType = ESSENTIALS_SEPARATION_ENABLED ? essentialsTypeFor(item) : null;
      const workflowIndex = ESSENTIALS_SEPARATION_ENABLED
        ? lineItems.slice(0, idx).filter((entry) => Boolean(essentialsTypeFor(entry)) === Boolean(essentialsType)).length
        : idx;
      const pickedRecord = essentialsType && essentialsRecord?.orderId === record.orderId
        ? essentialsRecord
        : record;
      const status = readItemState(pickedRecord.itemStatus, item, workflowIndex) || "not_picked";
      const pickedQty =
        status === "picked" ? item.quantity :
        status === "partial" ? (readItemState(pickedRecord.itemPickedQty, item, workflowIndex) || 0) :
        0; // missing or not_picked
      const mapping = essentialsType === "retail" ? caseMapping(item) : null;
      const confirmedFood = shipment?.foodPicks?.find(line=>line.key===lineItemKey(item));
      return {
        title: item.title, sku: item.sku, expectedQty: item.quantity,
        ...(shipment?.verifiedAt&&shipment.identityReviewKeys?.includes(lineItemKey(item))?{foodIdentityReview:true}:{}),
        pickedQty: confirmedFood ? confirmedFood.shipped : pickedQty,
        status: confirmedFood ? (confirmedFood.shipped===0?'missing':confirmedFood.shipped===item.quantity?'picked':'partial') : status,
        scanCodes: item.scanCodes || [item.sku].filter(Boolean),
        imageUrl: item.imageUrl || null, productTags: item.productTags || [],
        productCollections: item.productCollections || [], essentialsType,
        unitsPerCase: mapping?.unitsPerCase || 0,
      };
    });

    // Same crate-count logic used everywhere else in the app — closed
    // crates plus the currently-active one, if it actually has
    // anything in it. This is what tells receiving how many physical
    // boxes to expect for this delivery.
    const closedSet = new Set(record.closedCrates || []);
    const currentHasItems = crateHasAnyItems(record, record.currentCrateNumber);
    if (currentHasItems) closedSet.add(record.currentCrateNumber);
    const crateCount = closedSet.size;

    res.json({
      stopName: req.params.stopName,
      orderId: record.orderId,
      orderName: orderName,
      pickedBy: record.completedBy || record.pickedBy,
      completedAt: record.completedAt,
      ...(store==='Huntington' || shipment?.foodShipmentVersion ? {foodShipmentVersion:FOOD_SHIPMENT_VERSION} : {}),
      ...(shipment?.foodShipmentVersion ? {foodShipmentKey:shipment.key} : {}),
      ...(reviewDraft ? {shopifyReviewPending:true} : {}),
      deliveryDate: store ? (selected.deliveryDate || deliveryDate(source,record)) : null,
      shipmentVerifiedAt: shipment?.foodShipmentVersion ? shipment.verifiedAt : selected.shipmentVerifiedAt || null,
      isB2B: isB2B,
      crateCount,
      items,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Only the separate Hummus Fit Receiving service may commit a verified
// store receipt. This endpoint never touches food, Other Essentials, the
// picking record, warehouse stock, or any B2B location.
// Read-only verification through the existing inventory service. Receiving
// remains without inventory credentials or new Shopify scopes.
app.post("/api/receiving-adjustment-proof", async (req, res) => {
  const bearer = String(req.get("authorization") || "").replace(/^Bearer /, "");
  const identity = verifyLogisticsToken(bearer, "essentials.receive");
  if (!identity || identity.sub !== "hummusfit-receiving") return res.status(403).json({ error: "Receiving service authorization required" });
  const { groupId, orderId, variantId } = req.body || {};
  if (!/^gid:\/\/shopify\/InventoryAdjustmentGroup\/\d+$/.test(groupId || "") ||
      !/^gid:\/\/shopify\/Order\/\d+$/.test(orderId || "") ||
      (variantId && !/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(variantId))) return res.status(400).json({ error: "Exact Shopify identifiers required" });
  try {
    const orderData = await shopifyGraphQL(`query CorrectionOrder($orderId:ID!){order(id:$orderId){id name displayFulfillmentStatus customer{tags} lineItems(first:250){nodes{id sku quantity variant{inventoryItem{id}}} pageInfo{hasNextPage endCursor}} fulfillments(first:100){id createdAt status location{id} fulfillmentLineItems(first:250){nodes{quantity lineItem{id}} pageInfo{hasNextPage endCursor}}}}}`, { orderId });
    const tags = (orderData.order?.customer?.tags || []).map(t => t.toLowerCase());
    const local = Object.keys(POS_STORE_LOCATIONS).filter(store => tags.includes(`hummus fit ${store.toLowerCase()}`) || (store === "Islip" && tags.includes("hummus fit east islip")));
    if (local.length !== 1) return res.status(403).json({ error: "One exact Hummus Fit store destination required" });
    const proof = await posShopifyGraphQL(`query CorrectionGroup($groupId:ID!){node(id:$groupId){... on InventoryAdjustmentGroup{id createdAt referenceDocumentUri changes{name delta item{id sku} location{id name}}}}}`, { groupId });
    if (!/^gid:\/\/agent-hazar-receiving\/(FoodCorrection|ZeroCaseShortage|ExtraCorrection|ExtraCountConfirmation|ManualRetailConversion)\//.test(proof.node?.referenceDocumentUri||'')) return res.status(409).json({ error: "Receiving correction proof required" });
    let variant;
    if(variantId) {
      const data=await posShopifyGraphQL(`query ExtraVariantProof($id:ID!){productVariant(id:$id){id sku barcodes(first:20){nodes{value}} inventoryItem{id sku} product{title tags}}}`,{id:variantId});
      variant=data.productVariant ? {...data.productVariant, barcode: data.productVariant.barcodes?.nodes?.[0]?.value || ""} : null;
    }
    return res.json({ node: proof.node, order: orderData.order,variant });
  } catch (error) {
    console.error("[receiving-adjustment-proof]", error.message);
    return res.status(502).json({ error: "Shopify correction verification failed" });
  }
});

app.post("/api/essentials-pos-receipt", async (req, res) => {
  if (!ESSENTIALS_POS_CONVERSION_ENABLED || !ESSENTIALS_SEPARATION_ENABLED ||
      !POS_SHOPIFY_CLIENT_ID || !POS_SHOPIFY_CLIENT_SECRET) {
    return res.status(503).json({ error: "Essentials POS conversion is not enabled" });
  }
  const bearer = String(req.get("authorization") || "").replace(/^Bearer /, "");
  const identity = verifyLogisticsToken(bearer, "essentials.receive");
  if (!identity || identity.sub !== "hummusfit-receiving") {
    return res.status(403).json({ error: "Receiving service authorization required" });
  }
  try {
    const { store, orderId, receivedCounts, receiptEvidence, caseSkus } = req.body || {};
    const stopKey = String(store || "").trim().toLowerCase();
    const stop = VALID_STOP_NAMES.get(stopKey);
    if (!stop || stop.isB2B || !POS_STORE_LOCATIONS[store] || !orderId || !Number.isFinite(ESSENTIALS_POS_CUTOVER)) {
      return res.status(400).json({ error: "A valid Hummus Fit store, order and cutover are required" });
    }
    const archive = loadArchive()[stopKey];
    let batches;
    if (receiptEvidence) {
      const {receiptOrderIds,savedReceiptBatches}=require('./combined-retail-receipt');
      const orders=[];
      for(const id of receiptOrderIds(orderId)) {
        const data=await shopifyGraphQL(`query SavedReceiptOrder($id:ID!){order(id:$id){id name createdAt cancelledAt displayFulfillmentStatus customer{tags} lineItems(first:250){nodes{id sku title quantity variant{id inventoryItem{id} product{tags collections(first:100){nodes{title handle} pageInfo{hasNextPage endCursor}}}}} pageInfo{hasNextPage endCursor}} fulfillments(first:100){id createdAt status location{id} fulfillmentLineItems(first:250){nodes{quantity lineItem{id}} pageInfo{hasNextPage endCursor}}}}}`,{id});
        orders.push(data.order);
      }
      batches=savedReceiptBatches(store,orderId,receivedCounts,receiptEvidence,orders,ESSENTIALS_POS_CUTOVER,loadPosLedger());
    } else {
      if (!archive || archive.orderId !== orderId || archive.isB2B || !archive.shopifyFulfilled ||
          Date.parse(archive.createdAt) < ESSENTIALS_POS_CUTOVER) {
        return res.status(409).json({ error: "This is not a post-cutover fulfilled Hummus Fit Essentials order" });
      }
      batches=[{orderId,lines:receiptLines(archive, archive.essentialsRecord, receivedCounts, readItemState)}];
    }
    batches = require('./retail-retry-selection').selectedRetailBatches(batches, caseSkus);
    if (!batches.some(batch=>batch.lines.length)) return res.json({ ok: true, results: [] });
    const locationId = await exactStoreLocation(store);
    const results = [];
    for (const batch of batches) for (const line of batch.lines) {
      const orderId=batch.orderId,receiptOrder=batch.order;
      try {
        if(line.backordered) {
          results.push({store,sku:line.caseSku,status:'backordered',units:0,orderId,lineItemId:line.lineItemId,
            orderedCases:line.orderedCases,shopifyVerified:true,verifiedAt:new Date().toISOString()});
          continue;
        }
        if(line.receivedCases>0&&require('./store-fulfillment-policy').usesSafeCredits(receiptOrder)) {
          const matches=receiptOrder.lineItems.nodes.filter(i=>i.sku===line.caseSku);
          if(matches.length!==1) throw new Error('Exact Huntington case line required');
          await receivingService.verifyFulfillmentCredit(receiptOrder,matches[0]);
        }
        results.push(await convertOneReceivedLine(store, orderId, locationId, line));
      }
      catch (error) { results.push({ sku: line.caseSku, status: "requires_review", error: error.message }); }
    }
    res.json({ ok: results.every((result) => ["posted", "already_posted", "zero_received", "backordered"].includes(result.status)), results });
  } catch (error) {
    res.status(409).json({ error: error.message });
  }
});

// Staff may identify an off-order barcode, but lookup cannot write inventory.
// Only a unique exact Shopify variant match is returned to the receiving app.
app.post("/api/receiving-barcode-lookup", async (req, res) => {
  const bearer = String(req.get("authorization") || "").replace(/^Bearer /, "");
  const identity = verifyLogisticsToken(bearer, "essentials.receive");
  if (!identity || identity.sub !== "hummusfit-receiving") {
    return res.status(403).json({ error: "Receiving service authorization required" });
  }
  const store = String(req.body?.store || "");
  const code = String(req.body?.code || "").trim();
  if (!POS_STORE_LOCATIONS[store] || !/^[A-Za-z0-9_-]{5,60}$/.test(code)) {
    return res.status(400).json({ error: "A valid Hummus Fit store and scanned code are required" });
  }
  try {
    const query = `query ReceivingBarcode($search: String!) {
      productVariants(first: 10, query: $search) {
        nodes { id sku barcodes(first:20){nodes{value}} product { title status } }
        pageInfo { hasNextPage }
      }
    }`;
    const candidates = [];
    let truncated = false;
    for (const search of catalogSearches(code)) {
      const data = await posShopifyGraphQL(query, { search });
      candidates.push(...(data.productVariants?.nodes || []));
      truncated ||= Boolean(data.productVariants?.pageInfo?.hasNextPage);
    }
    if (truncated) return res.json({ status: "ambiguous", code });
    const match = exactCatalogMatch(code, candidates);
    if (match.status !== "matched") return res.json({ status: match.status, code });
    const variant = match.variant;
    return res.json({ status: "matched", code, variantId: variant.id,
      sku: variant.sku || "", title: variant.product?.title || "Unknown product",
      productStatus: variant.product?.status || "UNKNOWN" });
  } catch {
    return res.status(502).json({ error: "Catalog barcode lookup is temporarily unavailable" });
  }
});

app.get("/api/routes", (req, res) => {
  res.json({ routes: ROUTES, fleet: FLEET, fleetVehicleIds: VAN_TO_BOUNCIE_IMEI, drivers: DRIVERS, hq: HQ });
});
// Minimal, non-operational identity feed for Shipping OS. It deliberately
// contains no orders, customer details, drivers, assignments, or route state.
// Shipping uses these exact stop tags plus B2B destination ZIPs to keep every
// van-delivery customer out of the UPS/DHL workflow, including future orders.
app.get("/api/shipping-exclusions", (req, res) => {
  const stopTags = Array.from(VALID_STOP_NAMES.keys()).sort();
  const b2bDestinationZips = Array.from(B2B_ZIP_TO_STOP.keys()).sort();
  res.json({ version: 1, stopTags, b2bDestinationZips });
});
app.get("/api/b2b-routes-today", (req, res) => {
  const now = new Date();
  const todayDow = getEasternWeekday(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowDow = getEasternWeekday(tomorrow);
  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

  // Monday orders are commonly picked on Friday or Saturday, so the
  // operational board must expose Monday's route list throughout the
  // full preparation window (Friday-Monday), not only on Sunday. On
  // Monday, Tuesday remains directly beneath the live Monday routes so
  // the warehouse can prepare the next wave without changing screens.
  const visibleDays = [];
  // Wednesday's orders were prepared for Thursday delivery. Keep those
  // Thursday route cards on the board through Friday 2 PM ET during the
  // Thanksgiving catch-up, alongside the actual current routes.
  const thanksgivingCatchUp = thanksgivingCatchUpActive(now.getTime());
  const catchUpLabel = "Today — Wednesday orders (Thanksgiving catch-up)";
  if (thanksgivingCatchUp && todayDow === 5) {
    visibleDays.push({ day: 4, dayLabel: catchUpLabel });
  }
  visibleDays.push({
    day: todayDow,
    dayLabel: thanksgivingCatchUp && todayDow === 4 ? catchUpLabel : "Today — " + dayNames[todayDow],
  });
  if (todayDow === 5 || todayDow === 6) {
    visibleDays.push({ day: 1, dayLabel: "Preparing for Monday" });
  } else {
    visibleDays.push({
      day: tomorrowDow,
      dayLabel: "Tomorrow — " + dayNames[tomorrowDow],
    });
  }

  const visibleRoutes = visibleDays.flatMap(({ day, dayLabel }) =>
    B2B_ROUTES.filter((route) => route.day === day).map((route) => ({
      ...route,
      dayLabel,
    }))
  );

  res.json({
    routes: visibleRoutes,
    allRoutes: B2B_ROUTES,
    drivers: DRIVERS,
    // Added 8/12/2026 — the out-of-state board's van picker was missing
    // this entirely (it never got a real fleet dropdown, unlike the local
    // route board), so route.van ("Van 1"/"Van 2", just a route-slot
    // label) was the only thing shown, with no way to record which real
    // physical vehicle is actually running the route. fleet fixes that.
    fleet: FLEET,
    fleetVehicleIds: VAN_TO_BOUNCIE_IMEI,
    hq: HQ,
    todayDow,
  });
});
app.get("/api/state", (req, res) => {
  res.json(loadState());
});
app.get("/api/route-vehicle/:routeId", (req, res) => {
  const route = getRouteById(req.params.routeId);
  if (!route) return res.status(404).json({ error: "Route not found" });
  const state = loadState();
  const assignment = state.assignments[route.id] || {};
  const van = assignment.van || null;
  const vanImei = van ? VAN_TO_BOUNCIE_IMEI[van] || null : null;
  res.set("Cache-Control", "no-store");
  res.json({ routeId: route.id, assigned: Boolean(vanImei), van, vanImei });
});
app.get("/api/driver-track/:routeId", (req, res) => {
  const route = getRouteById(req.params.routeId);
  if (!route) return res.status(404).send("Route not found");
  const state = loadState();
  const van = state.assignments[route.id] && state.assignments[route.id].van;
  const vanImei = van ? VAN_TO_BOUNCIE_IMEI[van] || null : null;
  if (!vanImei) return res.status(409).send("Assign a van to this route before opening live tracking.");
  const access = signRouteTrackingToken(route.id, vanImei);
  if (!access) return res.status(503).send("Secure driver tracking is not configured.");
  res.set("Cache-Control", "no-store");
  res.redirect(`${FLEET_TRACKER_URL}/track.html?access=${encodeURIComponent(access)}`);
});
app.post("/api/assign", (req, res) => {
  const { routeId, van, driver } = req.body;
  if (!routeId) return res.status(400).json({ error: "routeId required" });
  const state = loadState();
  state.assignments[routeId] = {
    van: van == null ? (state.assignments[routeId]?.van ?? "") : canonicalVehicleName(van),
    driver: driver ?? state.assignments[routeId]?.driver ?? "",
  };
  saveState(state);
  res.json({ ok: true, state });
});
app.post("/api/stop-status", (req, res) => {
  const { stopId, status } = req.body;
  if (!stopId || !status) return res.status(400).json({ error: "stopId and status required" });
  const state = loadState();
  const now = new Date().toISOString();
  const existing = state.stopStatus[stopId] || {};
  const updated = { ...existing, status };
  if (status === "picked" && !existing.pickedAt) updated.pickedAt = now;
  if (status === "arrived" && !existing.arrivedAt) updated.arrivedAt = now;
  if (status === "delivered" && !existing.deliveredAt) updated.deliveredAt = now;
  if (status === "not_started") {
    // starting over on this stop — clear timestamps
    updated.pickedAt = null;
    updated.arrivedAt = null;
    updated.deliveredAt = null;
  }
  state.stopStatus[stopId] = updated;
  if (status === "delivered") {
    const stop = [...ROUTES, ...B2B_ROUTES]
      .flatMap((route) => route.stops)
      .find((candidate) => candidate.id === stopId);
    if (stop && !stop.isServiceStop) {
      const stopKey = pickingKeyFor(stop.name);
      if (markArchivedStopDelivered(stopKey, updated.deliveredAt || now) &&
          ordersCache.byStopName[stopKey]?.retainedAfterFulfillment) {
        ordersCache.byStopName[stopKey].deliveryComplete = true;
        ordersCache.byStopName[stopKey].deliveredAt = updated.deliveredAt || now;
      }
    }
  }
  saveState(state);
  res.json({ ok: true, state });
});

app.post("/api/stop-issue", (req, res) => {
  const { stopId, issue } = req.body;
  if (!stopId) return res.status(400).json({ error: "stopId required" });
  const state = loadState();
  const existing = state.stopStatus[stopId] || { status: "not_started" };
  state.stopStatus[stopId] = { ...existing, issue: Boolean(issue) };
  saveState(state);
  res.json({ ok: true, state });
});

function authorizedBoardReset(req, res, next) {
  const configuredToken = process.env.ROUTE_BOARD_WRITE_TOKEN || "";
  const authorization = req.get("authorization") || "";
  const suppliedToken = authorization.replace(/^Bearer\s+/i, "");
  const configuredBuffer = Buffer.from(configuredToken);
  const suppliedBuffer = Buffer.from(suppliedToken);
  const authorized = configuredBuffer.length > 0 &&
    configuredBuffer.length === suppliedBuffer.length &&
    crypto.timingSafeEqual(configuredBuffer, suppliedBuffer);
  if (!configuredToken) return res.status(503).json({ error: "Manager reset is not configured" });
  if (!authorized) return res.status(403).json({ error: "Manager authorization required" });
  next();
}

app.post("/api/reset-day", authorizedBoardReset, (req, res) => {
  const state = defaultState();
  saveState(state);
  res.json({ ok: true, state });
});

// ================= SHOPIFY — TODAY'S ORDERS BY STOP TAG =================
const SHOP_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN;
const SHOPIFY_TOKEN = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN;
const API_VERSION = "2025-01";

async function shopifyGraphQL(query, variables, apiVersion = API_VERSION) {
  if (!SHOP_DOMAIN || !SHOPIFY_TOKEN) {
    throw new Error("Missing SHOPIFY_STORE_DOMAIN or SHOPIFY_ADMIN_ACCESS_TOKEN");
  }
  const res = await fetch(`https://${SHOP_DOMAIN}/admin/api/${apiVersion}/graphql.json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": SHOPIFY_TOKEN,
    },
    body: JSON.stringify({ query, variables }),
    ...(apiVersion === '2026-07' ? { signal: AbortSignal.timeout(30000) } : {}),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Shopify API error: ${JSON.stringify(data.errors || data)}`);
  }
  if (data.errors && !data.data) {
    // No usable data at all — a genuine hard failure.
    throw new Error(`Shopify API error: ${JSON.stringify(data.errors)}`);
  }
  if (data.errors) {
    // Partial failure — GraphQL's normal behavior when one nested field
    // fails (like a missing permission on product images) while
    // everything else in the same request succeeds. Log it so it's
    // visible, but don't let one optional field break real order data
    // that came through fine.
    console.error("Shopify GraphQL partial error (continuing with partial data):", JSON.stringify(data.errors).slice(0, 300));
  }
  return data.data;
}

// POS conversion is deliberately separate from the existing fulfillment
// Flow. That Flow transfers case SKUs to store locations; after a verified
// physical receipt we exchange those cases for sell-unit SKUs at the SAME
// Shopify location. Older orders are excluded so manual corrections (notably
// Holbrook #743573) cannot be posted twice by a later receiving scan.
const ESSENTIALS_POS_CONVERSION_ENABLED = process.env.ESSENTIALS_POS_CONVERSION_ENABLED === "true";
const ESSENTIALS_POS_CUTOVER = Date.parse(process.env.ESSENTIALS_POS_CUTOVER || "2026-10-04T12:00:00Z");
const POS_LEDGER_FILE = path.join(PERSISTENT_DIR, "essentials-pos-receipts.json");
const posReceiptInFlight = new Set();
const POS_API_VERSION = "2026-10";
const POS_SHOPIFY_CLIENT_ID = process.env.SHOPIFY_POS_CLIENT_ID || "";
const POS_SHOPIFY_CLIENT_SECRET = process.env.SHOPIFY_POS_CLIENT_SECRET || "";
const getPosToken = createPosTokenProvider({
  shop: SHOP_DOMAIN,
  clientId: POS_SHOPIFY_CLIENT_ID,
  clientSecret: POS_SHOPIFY_CLIENT_SECRET,
});

function loadPosLedger() {
  return readConversionLedger(POS_LEDGER_FILE);
}
function savePosLedger(ledger) {
  writeConversionLedger(POS_LEDGER_FILE, ledger);
}
function writePosLedgerEntry(key, update) {
  // Read immediately before each synchronous write. Two stores can complete
  // receipts concurrently; a stale whole-file snapshot would erase the
  // other store's idempotency record.
  const ledger = loadPosLedger();
  ledger[key] = { ...(ledger[key] || {}), ...update };
  savePosLedger(ledger);
}
async function posShopifyGraphQL(query, variables) {
  if (!SHOP_DOMAIN) throw new Error("Shopify shop domain is not configured");
  const response = await fetch(`https://${SHOP_DOMAIN}/admin/api/${POS_API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await getPosToken() },
    body: JSON.stringify({ query, variables }),
  });
  const result = await response.json();
  if (!response.ok || result.errors?.length || !result.data) {
    throw new Error(`Shopify POS inventory query failed: ${JSON.stringify(result.errors || { status: response.status })}`);
  }
  return result.data;
}

async function exactStoreLocation(store) {
  const expectedName = POS_STORE_LOCATIONS[store];
  if (!expectedName) throw new Error(`${store} is not one of the 14 authorized Hummus Fit POS stores`);
  const data = await posShopifyGraphQL(`query StoreLocations { locations(first: 250) { nodes { id name isActive } } }`, {});
  const matches = (data.locations?.nodes || []).filter((location) =>
    location.isActive && location.name.trim() === expectedName);
  if (matches.length !== 1) throw new Error(`Exactly one active Shopify POS location is required for ${store}`);
  return matches[0].id;
}

async function exactInventoryItem(sku, locationId, requireSellable = false, allowInactiveLevel = false, mapping = null) {
  let variant;
  // Opt-in for verified retail pairs whose vendor SKU contains spaces. Never
  // broaden SKU search or change the existing food/picking lookup paths.
  if (mapping?.lookupByVariantId) {
    const id = requireSellable ? mapping.unitVariantId : mapping.caseVariantId;
    if (!/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(id || "")) {
      throw new Error("An approved Shopify variant ID is required for exact lookup");
    }
    const data = await posShopifyGraphQL(`query ExactMappedVariant($id: ID!, $locationId: ID!) {
      productVariant(id: $id) {
        id sku barcodes(first: 20) { nodes { value } } price product { status tags }
        inventoryItem { id duplicateSkuCount unitCost { amount } inventoryLevel(locationId: $locationId) { quantities(names: ["available"]) { name quantity } } }
      }
    }`, { id, locationId });
    variant = data.productVariant;
    const duplicateCount = variant?.inventoryItem?.duplicateSkuCount;
    const archivedId = requireSellable ? mapping.archivedUnitVariantId : mapping.archivedCaseVariantId;
    if (!variant || variant.id !== id || variant.sku !== sku ||
        (duplicateCount !== 0 && !(duplicateCount === 1 && archivedId))) {
      throw new Error(`Approved Shopify variant must have the exact unique SKU ${sku}`);
    }
    if (duplicateCount === 1) {
      const duplicates = await posShopifyGraphQL(`query ExactArchivedSkuDuplicate($search: String!, $locationId: ID!) {
        productVariants(first: 10, query: $search) {
          nodes { id sku product { status } inventoryItem {
            inventoryLevel(locationId: $locationId) { quantities(names: ["available"]) { name quantity } }
          } }
          pageInfo { hasNextPage }
        }
      }`, { search: `sku:${sku}`, locationId });
      const variants = duplicates.productVariants;
      const exact = (variants?.nodes || []).filter((candidate) => candidate.sku === sku);
      const archived = exact.find((candidate) => candidate.id === archivedId);
      const archivedAvailable = archived?.inventoryItem?.inventoryLevel?.quantities
        ?.find((entry) => entry.name === "available")?.quantity;
      if (variants?.pageInfo?.hasNextPage || exact.length !== 2 ||
          variant.product?.status !== "ACTIVE" ||
          !exact.some((candidate) => candidate.id === id && candidate.product?.status === "ACTIVE") ||
          !["ARCHIVED", "DRAFT"].includes(archived?.product?.status) ||
          (archivedAvailable !== undefined && archivedAvailable !== 0)) {
        throw new Error(`Approved Shopify variant has an unverified duplicate SKU ${sku}`);
      }
    }
  } else {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(sku)) throw new Error(`SKU is not safe for exact lookup: ${sku}`);
    const query = `query ExactSku($search: String!, $locationId: ID!) {
      productVariants(first: 10, query: $search) {
        nodes { id sku barcodes(first: 20) { nodes { value } } price product { status tags } inventoryItem { id unitCost { amount } inventoryLevel(locationId: $locationId) { quantities(names: ["available"]) { name quantity } } } }
      }
    }`;
    const data = await posShopifyGraphQL(query, { search: `sku:${sku}`, locationId });
    const matches = (data.productVariants?.nodes || []).filter((variant) => variant.sku === sku);
    if (matches.length !== 1) throw new Error(`Expected exactly one Shopify variant with SKU ${sku}; found ${matches.length}`);
    variant = matches[0];
  }
  const barcodes = (variant.barcodes?.nodes || []).map((entry) => String(entry.value || "").trim());
  const validBarcode = barcodes.some((value) => /^[0-9]{12,14}$/.test(value));
  if (requireSellable && mapping?.unitVariantId && variant.id !== mapping.unitVariantId) {
    throw new Error(`POS sell-unit SKU ${sku} no longer matches its approved Shopify variant`);
  }
  if (mapping?.caseVariantId && !requireSellable && variant.id !== mapping.caseVariantId) {
    throw new Error(`Case SKU ${sku} no longer matches its approved Shopify variant`);
  }
  if (requireSellable && (variant.product?.status !== "ACTIVE" ||
      !(Number(variant.price) > 0) ||
      (mapping?.requirePosSellUnitTag && !(variant.product?.tags || []).includes("pos-sell-unit")) ||
      (mapping?.unitBarcode && !barcodes.includes(mapping.unitBarcode)) ||
      (!validBarcode && !(mapping?.allowMissingBarcode && barcodes.length === 0)))) {
    throw new Error(`POS sell-unit SKU ${sku} must match its approved active product, price, and barcode policy`);
  }
  const inventory = variant.inventoryItem;
  const quantity = inventory?.inventoryLevel?.quantities?.find((entry) => entry.name === "available")?.quantity;
  if (!inventory?.id || (!allowInactiveLevel && !Number.isSafeInteger(quantity))) {
    throw new Error(`SKU ${sku} is not stocked with available quantity at this POS location`);
  }
  return {
    id: inventory.id, available: Number.isSafeInteger(quantity) ? quantity : null,
    price: Number(variant.price),
    unitCost: Number(inventory.unitCost?.amount),
    mappingPending: (variant.product?.tags || []).includes("mapping-pending"),
  };
}

const POS_ADJUST_MUTATION = `mutation ConvertReceivedCases($input: InventoryAdjustQuantitiesInput!, $key: String!) {
  inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
    inventoryAdjustmentGroup { id }
    userErrors { field message }
  }
}`;

const POS_ACTIVATE_MUTATION = `mutation ActivateReceivedSellUnit($inventoryItemId: ID!, $locationId: ID!, $key: String!) {
  inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) @idempotent(key: $key) {
    inventoryLevel { id }
    userErrors { field message }
  }
}`;

async function activateSellUnitAtStore(unitItem, locationId, key) {
  // API 2026-04+: omitting BOTH quantities preserves retained inactive stock.
  // Version the key because the old activation payload explicitly reset it.
  const activationKey = crypto.createHash("sha256").update(`activate-preserve-v2:${key}`).digest("hex");
  const data = await posShopifyGraphQL(POS_ACTIVATE_MUTATION, {
    inventoryItemId: unitItem.id, locationId, key: activationKey,
  });
  const result = data.inventoryActivate;
  if (!result?.inventoryLevel?.id || result.userErrors?.length) {
    throw new Error(`POS sell-unit activation failed: ${
      (result?.userErrors || []).map((error) => error.message).join("; ") || "Shopify did not confirm activation"
    }`);
  }
}

async function convertOneReceivedLine(store, orderId, locationId, line) {
  const key = receiptKey(store, orderId, line.caseSku);
  if (posReceiptInFlight.has(key)) return { sku: line.caseSku, status: "processing" };
  posReceiptInFlight.add(key);
  try {
    const ledger = loadPosLedger();
    const previous = ledger[key];
    const requestKey=require("./conversion-request-key").conversionRequestKey(key,path.join(PERSISTENT_DIR,"invalid-diagnostic-reversals.json"));
    if (previous?.status === "posted") return { sku: line.caseSku, status: "already_posted", units: previous.units, adjustmentId: previous.adjustmentId };
    if (previous?.status === "failed") return { sku: line.caseSku, status: "requires_review", error: previous.error };
    if (!line.receivedCases) return { sku: line.caseSku, status: "zero_received", units: 0 };
    if (line.error) return { sku: line.caseSku, status: "requires_mapping", error: line.error };

    let plan = previous?.plan;
    // Shopify's idempotency retention is bounded. An uncertain old request
    // must be reconciled against Shopify proof, never sent again as new stock.
    if (previous?.status === "pending" &&
        (!Number.isFinite(previous.startedAt) || previous.startedAt > Date.now() ||
         Date.now() - previous.startedAt >= 23 * 60 * 60 * 1000)) {
      return { sku: line.caseSku, status: "requires_review", error: "Uncertain conversion is too old to retry safely; verify its Shopify adjustment before continuing" };
    }
    if (plan && plan.receivedCases !== line.receivedCases) {
      return { sku: line.caseSku, status: "requires_review", error: "Receipt changed after POS conversion started" };
    }
    if (!plan) {
      const caseItem = await exactInventoryItem(line.caseSku, locationId, false, false, line);
      let unitItem = await exactInventoryItem(line.unitSku, locationId, true, true, line);
      // Check the entire catalog mapping and landed cost before creating even
      // an empty inventory level at a store. New POS items may not have been
      // activated at each of the 14 locations yet.
      validateCaseAndUnit(line, caseItem, unitItem);
      if (unitItem.available === null) {
        await activateSellUnitAtStore(unitItem, locationId, key);
        unitItem = await exactInventoryItem(line.unitSku, locationId, true, false, line);
      }
      plan = adjustmentPlan(line, caseItem, unitItem, locationId, key);
      writePosLedgerEntry(key, { status: "pending", store, orderId, caseSku: line.caseSku, plan, startedAt: Date.now() });
    }

    const result = await posShopifyGraphQL(POS_ADJUST_MUTATION, { input: plan.input, key: requestKey });
    const adjustment = result.inventoryAdjustQuantities;
    const errors = adjustment?.userErrors || [];
    if (!adjustment?.inventoryAdjustmentGroup?.id || errors.length) {
      const error = errors.map((entry) => entry.message).join("; ") || "Shopify did not confirm the inventory adjustment";
      writePosLedgerEntry(key, { status: "failed", error });
      return { sku: line.caseSku, status: "requires_review", error };
    }
    writePosLedgerEntry(key, { status: "posted", units: plan.units, adjustmentId: adjustment.inventoryAdjustmentGroup.id });
    return { sku: line.caseSku, status: "posted", units: plan.units, adjustmentId: adjustment.inventoryAdjustmentGroup.id };
  } finally {
    posReceiptInFlight.delete(key);
  }
}

// In-memory cache, refreshed on demand (not every request)
let ordersCache = { fetchedAt: 0, byStopName: {}, windowStart: null, windowEnd: null };
const ORDERS_CACHE_MS = 60 * 1000; // 1 minute
let ordersRefreshInFlight = null;

// Stale-while-revalidate: a full refresh (Shopify local + B2B pulls, plus
// the blueprint lane fetch inside sortItemsForPicking) can take 5-10+
// seconds. Blocking a request on that is fine for the very first-ever
// load, but is exactly what was freezing the picker mid-crate-close —
// their click happened to land right as the 60s cache expired, so it sat
// waiting on a full cold refetch before the crate label could even start
// rendering. After the first successful fetch, always return the
// (possibly slightly stale) cache immediately and refresh in the
// background for the next request instead.
async function fetchTodaysStopOrders() {
  const now = Date.now();
  // Apply the next-day 1 PM Eastern cutoff even if the one-minute Shopify cache is still
  // warm; never delay a scanner request just to refresh the order feed.
  Object.entries(ordersCache.byStopName).forEach(([key, order]) => {
    if (order.retainedAfterFulfillment &&
        !completedOrderVisible(order, VALID_STOP_NAMES.get(key), now)) {
      delete ordersCache.byStopName[key];
    }
  });
  // A cached local stop may contain both an expired order and a new one.
  // Refresh the merged stop before returning it, so the older order leaves
  // without hiding today's order or serving stale quantities to a picker.
  const hasExpiredLocalOrder = Object.entries(ordersCache.byStopName).some(([key, order]) =>
    !VALID_STOP_NAMES.get(key)?.isB2B && !order.retainedAfterFulfillment &&
    (order.orders?.length ? order.orders : [order]).some((part) => !localOrderVisible(part, now))
  );
  if (hasExpiredLocalOrder) {
    if (!ordersRefreshInFlight) {
      ordersRefreshInFlight = refreshOrdersCache().finally(() => {
        ordersRefreshInFlight = null;
      });
    }
    return ordersRefreshInFlight;
  }
  const isStale = now - ordersCache.fetchedAt >= ORDERS_CACHE_MS;
  const hasData = ordersCache.fetchedAt > 0;

  if (!isStale) {
    return ordersCache;
  }
  if (!hasData) {
    return refreshOrdersCache();
  }
  if (!ordersRefreshInFlight) {
    ordersRefreshInFlight = refreshOrdersCache()
      .catch((err) => {
        console.log(`Background orders refresh failed (serving stale data): ${err.message}`);
      })
      .finally(() => {
        ordersRefreshInFlight = null;
      });
  }
  return ordersCache;
}

// This express stop shares the Lake Grove ZIP with the storefront.
// Match only the gym's delivery address and a confirmed company label
// or an exact Crunch route tag; never match on ZIP or contact alone.
function isCrunchFitnessStoreOrder(order) {
  const address = order.shippingAddress;
  const normalize = (value) => String(value || "").toLowerCase().replace(/[.,#]/g, " ").replace(/\s+/g, " ").trim();
  const tags = normalizeOrderTags(order);
  return address?.provinceCode === "NY"
    && normalize(address?.city) === "lake grove"
    && /^11755(?:-\d{4})?$/.test(String(address?.zip || "").trim())
    && /^3174 middle country (rd|road)$/.test(normalize(address?.address1))
    && (["crunch lake grove", "crunch fitness", "crunch fitness lake grove"].includes(normalize(address?.company))
      || tags.includes("crunch fitness"));
}

async function refreshOrdersCache() {
  const now = Date.now();
  const { windowStart, windowEnd } = getOrderWindowEastern(new Date());

  let orders = [];
  let cursor = null;
  let hasNextPage = true;

  while (hasNextPage) {
    const query = `
      query($cursor: String, $queryString: String!) {
        orders(first: 50, after: $cursor, query: $queryString) {
          edges {
            cursor
            node {
              id
              name
              createdAt
              displayFulfillmentStatus
              tags
              customer { tags }
              shippingAddress { address1 city company provinceCode zip }
              lineItems(first: 250) {
                edges {
                  node {
                    id
                    title
                    quantity
                    sku
                    variantTitle
                    variant {
                      id
                      sku
                      barcode
                      inventoryItem { id tracked sku }

                      image { url }
                      product {
                        productType
                        tags
                        collections(first: 10) { nodes { title handle } }
                        featuredImage { url }
                      }
                      product { status }
                    }
                  }
                }
              }
            }
          }
          pageInfo { hasNextPage }
        }
      }
    `;
    const data = await shopifyGraphQL(query, {
      cursor,
      queryString: "status:any -status:cancelled -fulfillment_status:fulfilled",
    });

    const edges = data.orders.edges;
    orders = orders.concat(
      edges.map((e) => e.node).filter((order) =>
        order.displayFulfillmentStatus !== "FULFILLED" && localOrderVisible(order, now))
    );
    hasNextPage = data.orders.pageInfo.hasNextPage;
    cursor = edges.length ? edges[edges.length - 1].cursor : null;
    if (!edges.length) break;
  }

  const localGroupedByStop = {};
  orders.forEach((order) => {
    if (isCrunchFitnessStoreOrder(order)) {
      (localGroupedByStop["crunch fitness"] ||= []).push(order);
      return;
    }
    // Check BOTH the order's own tags and the customer's account-level
    // tags — a shared customer account (like PWRBLD, which places
    // orders for 3 different locations from one account) can still be
    // routed correctly by tagging the individual ORDER with the real
    // location, even when the customer-level tag alone can't tell the
    // locations apart.
    const tags = (order.tags || []).concat(order.customer?.tags || []).map((t) => t.trim());
    tags.forEach((tag) => {
      const key = tag.toLowerCase();
      // Only ever match a tag that's an actual real stop name from our
      // routes — ignore any other tag on the customer (marketing tags,
      // campaign names, unrelated labels, etc.)
      const stopMeta = VALID_STOP_NAMES.get(key);
      if (!stopMeta || stopMeta.isB2B || key === "crunch fitness") return; // B2B stops are handled separately below
      if (!localGroupedByStop[key]) localGroupedByStop[key] = [];
      localGroupedByStop[key].push(order);
    });
  });

  // Same reasoning as B2B: a store sometimes places a second or third
  // order the same day (an item was out of stock on the first order,
  // they added something after the fact, etc.) — every matching order
  // gets combined into one merged pick list instead of only keeping the
  // first one found, so nothing a picker needs is ever silently missed.
  const localByStopName = {};
  const lookupAlias=foodIdentity.createAliasVerifier(posShopifyGraphQL);
  for (const key of Object.keys(localGroupedByStop)) {
    const stopOrders = localGroupedByStop[key];
    const mergedItemsByKey = {};
    stopOrders.forEach((order) => {
      order.lineItems.edges.forEach((e) => {
        const node = e.node;
        const hasRealVariant =
          node.variantTitle && node.variantTitle.toLowerCase() !== "default title";
        const title = hasRealVariant ? `${node.title} — ${node.variantTitle}` : node.title;
        const itemKey = title + "::" + (node.sku || "");
        const imageUrl = (node.variant && (node.variant.image?.url || node.variant.product?.featuredImage?.url)) || null;
        const ref=foodIdentity.lineReference(order.id,node,node.variant?.sku===node.sku);
        if (mergedItemsByKey[itemKey]) {
          mergedItemsByKey[itemKey].quantity += node.quantity;
          mergedItemsByKey[itemKey].foodIdentityRefs.push(ref);
        } else {
          mergedItemsByKey[itemKey] = {
            title,
            foodIdentityRefs:[ref],
            quantity: node.quantity,
            sku: node.sku,
            scanCode: (node.variant?.barcode || node.sku || "").trim(),
            scanCodes: barcodeCodesForProduct(title, node.variant?.barcode, node.sku),
            productType: node.variant?.product?.productType || null,
            productTags: [...(node.variant?.product?.tags || [])],
            productCollections: (node.variant?.product?.collections?.nodes || []).map((collection) => ({
              title: collection.title,
              handle: collection.handle,
            })),
            imageUrl,
          };
        }
      });
    });
    // Only foods are covered by this identity policy; retail/case mappings
    // retain their existing separate requirements. Historical SKU is never
    // rewritten. A reused or ambiguous barcode is not accepted automatically.
    if(canonicalStore(key)) for(const item of Object.values(mergedItemsByKey)){
      if(essentialsTypeFor(item))continue;
      const refs=item.foodIdentityRefs;
      if(!refs.some(r=>r.sku!==r.currentSku))continue;
      const oneIdentity=foodIdentity.validRefs(item,refs);
      const current=refs[0].currentBarcode||refs[0].currentSku;
      const currentSafe=oneIdentity&&await lookupAlias(current,refs[0].variantId,false);
      const oldSafe=currentSafe&&await lookupAlias(item.sku,refs[0].variantId,true);
      for(const ref of refs)ref.aliasSafe=oldSafe;
      item.scanCodes=currentSafe?[...new Set([current,...(oldSafe?[item.sku]:[])])]:[];
      item.scanCode=currentSafe?current:'';
    }
    // A stable id that only changes when the actual SET of orders for
    // this stop changes — adding a new (e.g. backordered-item) order
    // correctly resets/expands the picking record, but re-syncing the
    // same set of orders never wipes progress already made.
    const sortedIds = stopOrders.map((o) => o.id).sort();
    localByStopName[key] = {
      foodIdentityVersion:canonicalStore(key)?foodIdentity.VERSION:undefined,
      identityWarnings:canonicalStore(key)?foodIdentity.preflight(Object.values(mergedItemsByKey).filter(item=>!essentialsTypeFor(item))):[],
      orderId: sortedIds.join(","),
      orderName: stopOrders.map((o) => o.name).join(", "),
      orderCount: stopOrders.length,
      createdAt: stopOrders.map((o) => o.createdAt).sort()[0],
      // Per-order name + placed time — a store ordering twice in one day
      // merges into a single pick list (see comment above), but the
      // picking LIST screen still needs to show each individual order's
      // own timestamp so it's obvious a second order came in later, not
      // just a combined item count.
      // id kept alongside name/createdAt so a finished pick can auto-
      // fulfill the REAL underlying Shopify order(s) — a merged multi-
      // order stop needs its own fulfillment call per real order id.
      orders: stopOrders.map((o) => ({ id: o.id, name: o.name, createdAt: o.createdAt })).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      lineItems: await sortItemsForPicking(Object.values(mergedItemsByKey)),
      isB2B: false,
    };
  }

  const activeByStopName = Object.assign({}, localByStopName, await fetchB2BStopOrders());
  ordersCache = {
    fetchedAt: now,
    byStopName: mergeRecentCompletedOrders(activeByStopName, loadArchive(), VALID_STOP_NAMES, now),
    windowStart,
    windowEnd,
  };
  return ordersCache;
}

// B2B customers order on their own schedule — sometimes days ahead of an
// actual delivery, sometimes with more than one separate order for the
// same upcoming stop. Local's narrow same-day window and "first order
// wins" logic would silently miss or drop real orders for these stops,
// so B2B gets its own fetch: pull every order that still needs fulfillment,
// regardless of age, and combine every matching order for a stop into
// one merged pick list instead of keeping only the first.
// A shared customer account (like PWRBLD or Ares, which order for
// several different physical locations from one account) can't be told
// apart by customer-level tags alone. A unique shipping ZIP can identify
// an untagged order, but multiple stops may share one physical drop
// (Brookfield/Fishkill), so retain every stop for each ZIP and require a
// specific order or customer tag when the ZIP is ambiguous.
const B2B_ZIP_TO_STOP = new Map();
B2B_ROUTES.forEach((route) => {
  route.stops.forEach((s) => {
    if (s.exactStoreOrderOnly) return; // Never send other orders in this ZIP to the store.
    const zipMatch = (s.address || "").match(/\b(\d{5})\b(?!.*\d{5})/);
    if (zipMatch) {
      if (!B2B_ZIP_TO_STOP.has(zipMatch[1])) B2B_ZIP_TO_STOP.set(zipMatch[1], new Set());
      B2B_ZIP_TO_STOP.get(zipMatch[1]).add(s.name.toLowerCase());
    }
  });
});

// Keep the store's Shopify order identity separate from the van's shared
// Brookfield handoff. Never assign other Brookfield/Fishkill orders here.
function isPoughkeepsieStoreOrder(order, customerTags) {
  if (!customerTags.includes("hummus fit poughkeepsie")) return false;
  const address = order.shippingAddress;
  const normalize = (value) => String(value || "").toLowerCase().replace(/[.,#]/g, " ").replace(/\s+/g, " ").trim();
  const street = normalize(address?.address1);
  const suite = normalize(address?.address2);
  const city = normalize(address?.city);
  const zip = String(address?.zip || "").trim();
  return (
    address?.provinceCode === "NY" && city === "poughkeepsie" && /^12601(?:-\d{4})?$/.test(zip)
    && /^2521 south (rd|road)( (?:(?:suite|ste|unit) )?1b)?$/.test(street)
    && /^(?:(?:(?:suite|ste|unit) )?1b)?$/.test(suite)
  ) || (
    address?.provinceCode === "CT" && city === "brookfield" && /^06804(?:-\d{4})?$/.test(zip)
    && /^540 federal (rd|road)( (?:(?:suite|ste|unit) )?2b)?$/.test(street)
    && /^(?:(?:(?:suite|ste|unit) )?2b)?$/.test(suite)
  );
}

async function fetchB2BStopOrders() {
  let orders = [];
  let cursor = null;
  let hasNextPage = true;

  while (hasNextPage) {
    const query = `
      query($cursor: String, $queryString: String!) {
        orders(first: 50, after: $cursor, query: $queryString) {
          edges {
            cursor
            node {
              id
              name
              createdAt
              displayFulfillmentStatus
              tags
              customer { tags }
              shippingAddress { address1 address2 city company provinceCode zip }
              lineItems(first: 250) {
                edges {
                  node {
                    title
                    quantity
                    sku
                    variantTitle
                    variant {
                      barcode
                      image { url }
                      product {
                        productType
                        tags
                        collections(first: 10) { nodes { title handle } }
                        featuredImage { url }
                      }
                    }
                  }
                }
              }
            }
          }
          pageInfo { hasNextPage }
        }
      }
    `;
    const data = await shopifyGraphQL(query, {
      cursor,
      queryString: "status:any -status:cancelled -fulfillment_status:fulfilled",
    });
    const edges = data.orders.edges;
    orders = orders.concat(
      edges.map((e) => e.node).filter((order) => order.displayFulfillmentStatus !== "FULFILLED")
    );
    hasNextPage = data.orders.pageInfo.hasNextPage;
    cursor = edges.length ? edges[edges.length - 1].cursor : null;
    if (!edges.length) break;
  }

  // Group every matching order per stop, then merge them into one
  // combined pick list — summing quantities for the same item across
  // orders rather than keeping separate lines, since a picker needs
  // "how many total," not an order-by-order breakdown.
  const groupedByStop = {};
  orders.forEach((order) => {
    if (isCrunchFitnessStoreOrder(order)) return;
    // Location precedence matters for shared wholesale accounts. An exact
    // tag on the individual order is authoritative. Otherwise use the
    // unique shipping ZIP before a customer-level location tag; this prevents
    // a stale tag on a shared Ares/PWRBLD login from overriding a distinct
    // destination. For a shared ZIP, only one matching customer tag can decide.
    const orderTags = normalizeOrderTags({ tags: order.tags }).filter((tag) => tag !== "poughkeepsie");
    const customerTags = normalizeOrderTags({ tags: order.customer?.tags }).filter((tag) => tag !== "poughkeepsie");
    const tags = orderTags.concat(customerTags);
    const zip = String(order.shippingAddress?.zip || "").match(/\d{5}/)?.[0];
    const zipCandidates = zip ? B2B_ZIP_TO_STOP.get(zip) : [];
    const key = VALID_STOP_NAMES.get("poughkeepsie")?.isB2B
      && !orderTags.some((tag) => VALID_STOP_NAMES.has(tag))
      && isPoughkeepsieStoreOrder(order, customerTags) ? "poughkeepsie" : selectB2BStop({
      orderTags,
      customerTags,
      zipCandidates,
      useZip: hasB2BSignal(tags),
      isEligible: (key) => Boolean(VALID_STOP_NAMES.get(key)?.isB2B),
    });
    if (!key) {
      if (hasUnmatchedB2BRouteIntent({
        tags,
        zipCandidates,
        hasLocalStop: tags.some((tag) => VALID_STOP_NAMES.get(tag)?.isB2B === false),
      })) console.warn(`Out-of-state route candidate ${order.name} has no unambiguous stop; not assigning by ZIP ${zip || "unknown"}`);
      return;
    }
    if (!groupedByStop[key]) groupedByStop[key] = [];
    groupedByStop[key].push(order);
  });

  const byStopName = {};
  for (const key of Object.keys(groupedByStop)) {
    const stopOrders = groupedByStop[key];
    const mergedItemsByKey = {}; // "title::sku" -> combined item
    stopOrders.forEach((order) => {
      order.lineItems.edges.forEach((e) => {
        const node = e.node;
        const hasRealVariant =
          node.variantTitle && node.variantTitle.toLowerCase() !== "default title";
        const title = hasRealVariant ? `${node.title} — ${node.variantTitle}` : node.title;
        const itemKey = title + "::" + (node.sku || "");
        const imageUrl = (node.variant && (node.variant.image?.url || node.variant.product?.featuredImage?.url)) || null;
        if (mergedItemsByKey[itemKey]) {
          mergedItemsByKey[itemKey].quantity += node.quantity;
        } else {
          mergedItemsByKey[itemKey] = {
            title,
            quantity: node.quantity,
            sku: node.sku,
            scanCode: (node.variant?.barcode || node.sku || "").trim(),
            scanCodes: barcodeCodesForProduct(title, node.variant?.barcode, node.sku),
            productType: node.variant?.product?.productType || null,
            productTags: [...(node.variant?.product?.tags || [])],
            productCollections: (node.variant?.product?.collections?.nodes || []).map((collection) => ({
              title: collection.title,
              handle: collection.handle,
            })),
            imageUrl,
          };
        }
      });
    });
    // A stable id that only changes when the actual SET of orders for
    // this stop changes — adding a new order correctly resets/expands
    // the picking record, but re-syncing the same set of orders never
    // wipes progress already made.
    const sortedIds = stopOrders.map((o) => o.id).sort();
    byStopName[key] = {
      orderId: sortedIds.join(","),
      orderName: stopOrders.map((o) => o.name).join(", "),
      orderCount: stopOrders.length,
      createdAt: stopOrders.map((o) => o.createdAt).sort()[0],
      // id kept alongside name/createdAt so a finished pick can auto-
      // fulfill the REAL underlying Shopify order(s) — a merged multi-
      // order stop needs its own fulfillment call per real order id.
      orders: stopOrders.map((o) => ({ id: o.id, name: o.name, createdAt: o.createdAt })).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      lineItems: await sortItemsForPicking(Object.values(mergedItemsByKey)),
      isB2B: true,
    };
  }
  return byStopName;
}

app.get("/api/today-orders", async (req, res) => {
  const now = new Date();
  const scheduledToday = {};
  VALID_STOP_NAMES.forEach((meta, key) => {
    scheduledToday[key] = isStopScheduledToday(meta, now);
  });
  try {
    const cache = await fetchTodaysStopOrders();
    const state = loadState();
    const pickingStatus = {};
    Object.keys(cache.byStopName).forEach((key) => {
      const order = cache.byStopName[key];
      // This also restores an archived, fulfilled snapshot after the daily
      // live picking state resets, so route cards keep their real completed
      // and crate status through delivery and store receiving.
      const record = getPickingRecord(state, key, order);
      // How many distinct crates exist for this order so far — closed
      // ones plus whichever one is currently active, if it actually has
      // anything in it. This is what tells a driver how many physical
      // boxes to expect/load for this stop.
      const closedSet = new Set(record.closedCrates || []);
      const currentHasItems = crateHasAnyItems(record, record.currentCrateNumber);
      if (currentHasItems) closedSet.add(record.currentCrateNumber);
      const crateCount = closedSet.size;

      if (record.completedAt) {
        pickingStatus[key] = {
          status: "completed",
          pickedBy: record.completedBy,
          startedAt: record.startedAt,
          completedAt: record.completedAt,
          crateCount,
          completion: completionView(state,key,order),
        };
        return;
      }
      const statuses = Object.values(record.itemStatus || {});
      const addressedCount = statuses.filter((s) => s !== "not_picked").length;
      const totalItems = order.lineItems.length;
      const percent = totalItems > 0 ? Math.round((addressedCount / totalItems) * 100) : 0;
      const anyTouched = statuses.length > 0;
      if (record.pickedBy || anyTouched) {
        pickingStatus[key] = { status: "in_progress", pickedBy: record.pickedBy, percent, crateCount };
        return;
      }
      pickingStatus[key] = { status: "not_started", crateCount: 0 };
    });
    saveState(state);
    res.json({
      byStopName: cache.byStopName,
      windowStart: cache.windowStart,
      windowEnd: cache.windowEnd,
      scheduledToday,
      pickingStatus,
      configured: Boolean(SHOP_DOMAIN && SHOPIFY_TOKEN),
    });
  } catch (err) {
    res.json({ byStopName: {}, scheduledToday, pickingStatus: {}, configured: false, error: err.message });
  }
});

// ================= PACKING SLIP PDF =================
app.get("/api/packing-slip/:stopName", async (req, res) => {
  try {
    const cache = await fetchTodaysStopOrders();
    const key = decodeURIComponent(req.params.stopName).toLowerCase();
    const order = cache.byStopName[key];
    if (!order) {
      return res.status(404).send("No order found for this stop in the current order window.");
    }
    const pickingState = loadState();
    const pickingRecord = getPickingRecord(pickingState, key, order);
    saveState(pickingState);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${order.orderName}-packing-slip.pdf"`);

    const doc = new PDFDocument({ margin: 50 });
    doc.pipe(res);

    const checkboxX = 50;
    const qtyX = 95;
    const itemX = 130;
    const itemWidth = 250;
    const locationX = 388;
    const locationWidth = 155;
    const boxSize = 14;
    const BRAND_ORANGE = "#E8612C";
    const INK_DARK = "#222222";
    const ZEBRA_TINT = "#F3F3F1";

    const laneIndex = await loadLocationIndex();
    // Non-fridge supply items (paper goods, plastic goods, spoons, garbage
    // bags, etc.) live on the other side of the building from the fridge/
    // backstock area, and will never appear in the blueprint lane feed —
    // they need to sort dead last, AFTER food items that just haven't been
    // wired into the blueprint yet (like Overnight Oats/snacks, which are
    // real fridge items the live lanes API doesn't track). Without this,
    // both groups fell into the same "unmatched" bucket and got shuffled
    // together at the bottom.
    const SUPPLY_KEYWORDS = /\b(spoon|fork|knife|utensil|napkin|garbage bag|trash bag|paper|plastic|cup|lid|straw|sleeve|packaging|hoodie|apparel|gift card|crop hoodie)\b/i;
    const itemsWithMeta = order.lineItems.map((item, originalIdx) => ({
      item,
      originalIdx,
      location: findLocation(laneIndex, item.title),
      isSupply: SUPPLY_KEYWORDS.test(item.title),
    }));
    const UNMATCHED_SORT_KEY = [999, "ZZZ", 999, 999];
    itemsWithMeta.sort((a, b) => {
      const tierA = a.location ? 0 : a.isSupply ? 2 : 1;
      const tierB = b.location ? 0 : b.isSupply ? 2 : 1;
      if (tierA !== tierB) return tierA - tierB;
      if (tierA === 0) {
        const ka = a.location.sortKey;
        const kb = b.location.sortKey;
        for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
          const av = ka[i] === undefined ? 0 : ka[i];
          const bv = kb[i] === undefined ? 0 : kb[i];
          if (av < bv) return -1;
          if (av > bv) return 1;
        }
        return 0;
      }
      // Both unmatched-food or both supplies: alphabetical within the tier.
      return a.item.title.localeCompare(b.item.title);
    });
    const unmatchedTitles = itemsWithMeta.filter((m) => !m.location).map((m) => m.item.title);

    function drawColumnHeaders() {
      const headerY = doc.y;
      doc.font("Helvetica-Bold").fontSize(9).fillColor("#8A8580");
      doc.text("PICKED", checkboxX, headerY, { width: 40, lineBreak: false });
      doc.text("QTY", qtyX, headerY, { width: 30, lineBreak: false });
      doc.text("ITEM", itemX, headerY, { lineBreak: false });
      doc.text("WALK-IN LOCATION", locationX, headerY, { width: locationWidth, lineBreak: false });
      doc.y = headerY + 16;
      doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor(INK_DARK).lineWidth(1).stroke();
      doc.y += 10;
    }

    const pageUsableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const stopNameUpper = req.params.stopName.toUpperCase();

    const BAND_HEIGHT = 150;
    doc.rect(0, 0, doc.page.width, BAND_HEIGHT).fill(BRAND_ORANGE);
    doc.font("Helvetica-Bold").fontSize(18).fillColor("#FFFFFF")
      .text("HUMMUS FIT", 50, 34, { width: pageUsableWidth });
    const stopFontSize = fitTextFontSize(doc, stopNameUpper, pageUsableWidth, 60, 32);
    doc.font("Helvetica-Bold").fontSize(stopFontSize).fillColor("#FFFFFF")
      .text(stopNameUpper, 50, 62, { width: pageUsableWidth });

    doc.y = BAND_HEIGHT + 26;
    doc.font("Helvetica-Bold").fontSize(11).fillColor(INK_DARK).text("PACKING SLIP", { align: "left" });
    doc.moveDown(0.6);

    doc.font("Helvetica-Bold").fontSize(13).fillColor("#111111").text(`Order: ${order.orderName}`);
    doc.font("Helvetica").fontSize(10).fillColor("#666666").text(`Date: ${new Date(order.createdAt).toLocaleString("en-US", { timeZone: "America/New_York" })}`);
    doc.moveDown(1);

    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor("#dddddd").stroke();
    doc.moveDown(0.7);
    drawColumnHeaders();

    const pageBottom = doc.page.height - doc.page.margins.bottom;

    itemsWithMeta.forEach(({ item, originalIdx, location }, idx) => {
      const itemStatus = pickingRecord && pickingRecord.itemStatus ? readItemState(pickingRecord.itemStatus, item, originalIdx) : undefined;
      const isPartial = itemStatus === "partial";
      const pickedQty = isPartial && pickingRecord && pickingRecord.itemPickedQty ? readItemState(pickingRecord.itemPickedQty, item, originalIdx) : undefined;
      const qtyLabel = isPartial && pickedQty !== undefined ? `${pickedQty}/${item.quantity}` : String(item.quantity);
      const displayTitle = isPartial ? `${item.title} (SHORT)` : item.title;
      const locationLabel = location ? location.laneLabel : "\u2014 NOT ON FILE \u2014";

      const textHeight = Math.max(
        doc.heightOfString(displayTitle, { width: itemWidth, fontSize: 11 }),
        doc.heightOfString(locationLabel, { width: locationWidth, fontSize: 10 })
      );
      const estimatedRowHeight = Math.max(boxSize + 8, textHeight + 8);

      if (doc.y + estimatedRowHeight > pageBottom) {
        doc.addPage();
        doc.y = 50;
        drawColumnHeaders();
      }

      const rowY = doc.y;

      if (idx % 2 === 1) {
        doc.rect(46, rowY - 3, 503, estimatedRowHeight).fill(ZEBRA_TINT);
      }

      doc
        .rect(checkboxX, rowY, boxSize, boxSize)
        .lineWidth(1.4)
        .strokeColor(INK_DARK)
        .stroke();

      doc.fontSize(11).fillColor("#111111");
      doc.text(qtyLabel, qtyX, rowY + 1, { width: 30 });
      doc.text(displayTitle, itemX, rowY + 1, { width: itemWidth });

      doc.font("Helvetica-Bold").fontSize(10).fillColor(location ? BRAND_ORANGE : "#B23A2E");
      doc.text(locationLabel, locationX, rowY + 1, { width: locationWidth });
      doc.font("Helvetica").fillColor("#111111");

      const afterTextY = doc.y;
      const rowHeight = Math.max(boxSize + 6, afterTextY - rowY + 6, estimatedRowHeight);
      doc.y = rowY + rowHeight;
    });

    // Reserve real room for the divider, total-items line, and the
    // unmatched-location warning (if any) before drawing them — measured
    // with heightOfString instead of a flat guess, so this footer can
    // never silently run off the bottom of the page the way the original
    // 50-item cutoff bug did. Previously this warning line could get cut
    // off with no page break, silently dropping items from the list.
    const totalItems = order.lineItems.reduce((sum, i) => sum + i.quantity, 0);
    const totalItemsText = `Total items: ${totalItems}`;
    const unmatchedText = unmatchedTitles.length
      ? `No walk-in location on file for: ${unmatchedTitles.join(", ")}`
      : null;

    let footerHeight = 10 + doc.heightOfString(totalItemsText, { width: pageUsableWidth, fontSize: 10 }) + 10;
    if (unmatchedText) {
      footerHeight += 6 + doc.heightOfString(unmatchedText, { width: pageUsableWidth, fontSize: 9 });
    }

    if (doc.y + footerHeight > pageBottom) {
      doc.addPage();
      doc.y = 50;
    }

    doc.moveDown(0.8);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor("#dddddd").stroke();
    doc.moveDown(0.5);

    doc.fontSize(10).fillColor("#666666").text(totalItemsText, 50, doc.y, { width: pageUsableWidth });

    if (unmatchedText) {
      doc.moveDown(0.4);
      doc.font("Helvetica-Bold").fontSize(9).fillColor("#B23A2E")
        .text(unmatchedText, 50, doc.y, { width: pageUsableWidth });
      doc.font("Helvetica");
    }

    doc.end();
  } catch (err) {
    res.status(500).send("Error generating packing slip: " + err.message);
  }
});

// ================= DIGITAL PICKING SYSTEM =================
// Lets the warehouse/fridge crew pick each order on an iPhone/iPad
// instead of (or alongside) the printed paper slip, and generates a
// separate "Missing Items" report for anything that couldn't be found.

function pickingKeyFor(stopName) {
  return stopName.toLowerCase();
}

// Stable identity for a line item within one order's merged lineItems
// array — title+sku, matching the exact key both fetchTodaysStopOrders'
// and fetchB2BStopOrders' own mergedItemsByKey already dedupe on, so
// it's guaranteed unique within a given order's lineItems. Per-item
// picking state (status/notes/qty/scans/crates) is keyed by THIS now,
// never by raw array position — position shifts every time
// sortItemsForPicking re-sorts a growing/shrinking merged item list,
// which used to silently corrupt which stored status applied to which
// real item (confirmed root cause alongside the orderId-reset bug,
// Tony's report 9/2026).
function lineItemKey(item) {
  return item.title + "::" + (item.sku || "");
}

// Reads one item's state, preferring the stable key but falling back to
// the legacy numeric-index key — lets a picking record written before
// this migration keep displaying correctly until it's next touched,
// instead of appearing to silently reset the moment this deploys.
function readItemState(dict, item, idx) {
  if (!dict) return undefined;
  const key = lineItemKey(item);
  if (Object.prototype.hasOwnProperty.call(dict, key)) return dict[key];
  return dict[idx];
}

// Converts an internal stable-keyed per-item state dict into the
// index-keyed shape the frontend expects (it addresses items by their
// position in the lineItems array it was given), using THIS order's
// current lineItems ordering. Same legacy-numeric-index fallback as
// readItemState, applied across the whole dict at once.
function toIndexKeyedDict(dict, lineItems) {
  const out = {};
  if (!dict) return out;
  (lineItems || []).forEach((item, idx) => {
    const val = readItemState(dict, item, idx);
    if (val !== undefined) out[idx] = val;
  });
  return out;
}

// Physical-unit progress for the picker. A line item can represent dozens of
// meals, so row completion alone can stay at 0 while the picker has already
// verified real units. This count advances on every barcode scan and still
// reaches 100% when missing/partial rows are reviewed.
function pickingUnitProgress(record, lineItems) {
  let pickedUnits = 0;
  let missingUnits = 0;
  let totalUnits = 0;
  (lineItems || []).forEach((item, idx) => {
    const quantity = Math.max(0, Number(item.quantity) || 0);
    const status = readItemState(record.itemStatus, item, idx) || "not_picked";
    totalUnits += quantity;
    if (status === "picked") {
      pickedUnits += quantity;
    } else if (status === "missing") {
      missingUnits += quantity;
    } else if (status === "partial") {
      const pickedQty = Math.max(0, Math.min(quantity, Number(readItemState(record.itemPickedQty, item, idx)) || 0));
      pickedUnits += pickedQty;
      missingUnits += quantity - pickedQty;
    } else {
      pickedUnits += Math.max(0, Math.min(quantity, Number(readItemState(record.itemScannedCount, item, idx)) || 0));
    }
  });
  return { pickedUnits, missingUnits, totalUnits };
}

function getPickingRecord(state, stopName, order) {
  const key = pickingKeyFor(stopName);
  let existing = state.picking[key];
  if (order.retainedAfterFulfillment && (!existing || existing.orderId !== order.orderId || !existing.completedAt)) {
    const archived = loadArchive()[key];
    if (archived && archived.orderId === order.orderId && archived.completedAt) {
      state.picking[key] = { ...archived };
      existing = state.picking[key];
    }
  }
  // A brand new record only gets seeded when there's genuinely nothing
  // there yet, OR the last thing there was already a FINISHED order
  // whose orderId doesn't match this one anymore — i.e. a real new
  // order cycle has started for this stop after the previous one was
  // completed and archived. Resetting on ANY orderId change (the old
  // behavior) wiped live scanning progress the instant a new order
  // arrived mid-pick, or one order in a merged multi-order set got
  // fulfilled elsewhere — a confirmed real data-loss bug (Tony,
  // 9/2026). While picking is still actively in progress (not
  // completed yet), the merged orderId string is allowed to keep
  // drifting underneath it without ever wiping anything — only the
  // order reference (name/id shown in the UI) gets kept current.
  const needsFreshRecord = shouldStartNewPickingRecord(existing, order);
  if (needsFreshRecord) {
    state.picking[key] = {
      orderId: order.orderId,
      orderName: order.orderName,
      itemStatus: {}, // stable item key -> 'not_picked' | 'picked' | 'missing' | 'partial'
      itemNotes: {}, // stable item key -> free text reason
      itemPickedQty: {}, // stable item key -> actual quantity picked (only meaningful for 'partial')
      itemScannedCount: {}, // stable item key -> how many individual units have actually been scanned so far
      itemCrateNumber: {}, // stable item key -> which crate this item is CURRENTLY active in (legacy/presence field — see itemCrateBreakdown for real per-crate quantities)
      itemCrateBreakdown: {}, // stable item key -> { crateNumber: unitsPhysicallyPackedIntoThatCrate } — a large-quantity item can legitimately get split across crates if "New Crate" is tapped mid-scan, so quantity has to be tracked per crate, not just one crate per item
      currentCrateNumber: 1, // crate currently being filled; increments via "New Crate"
      closedCrates: [], // list of crate numbers already closed out (label already printed)
      pickedBy: null, // employee name working this order
      startedAt: null, // set once, the first moment picking actually begins
      completedAt: null, // set once Finish Order succeeds
      completedBy: null,
    };
  } else {
    // Keep every bit of picking progress already made — just keep the
    // order reference (name/id) current so the UI shows the right
    // order info even as the underlying merged order set shifts.
    state.picking[key].orderId = order.orderId;
    state.picking[key].orderName = order.orderName;
  }
  if (!state.picking[key].itemPickedQty) state.picking[key].itemPickedQty = {}; // migrate older records
  if (!state.picking[key].itemScannedCount) state.picking[key].itemScannedCount = {};
  if (!state.picking[key].itemCrateNumber) state.picking[key].itemCrateNumber = {};
  if (!state.picking[key].itemCrateBreakdown) state.picking[key].itemCrateBreakdown = {};
  if (!state.picking[key].currentCrateNumber) state.picking[key].currentCrateNumber = 1;
  if (!state.picking[key].closedCrates) state.picking[key].closedCrates = [];
  if (state.picking[key].startedAt === undefined) state.picking[key].startedAt = null;
  foodIdentity.captureFoodIdentity(state.picking[key],order);
  return state.picking[key];
}

function normalizedPickingWorkflow(value) {
  return normalizePickingWorkflow(value, ESSENTIALS_SEPARATION_ENABLED);
}

function lineItemsForPickingWorkflow(order, workflow) {
  return lineItemsForWorkflow(order, workflow, ESSENTIALS_SEPARATION_ENABLED);
}

function orderForPickingWorkflow(order, workflow) {
  return { ...order, lineItems: lineItemsForPickingWorkflow(order, workflow) };
}

function newWorkflowPickingRecord(order) {
  return {
    orderId: order.orderId,
    orderName: order.orderName,
    itemStatus: {},
    itemNotes: {},
    itemPickedQty: {},
    itemScannedCount: {},
    itemCrateNumber: {},
    itemCrateBreakdown: {},
    currentCrateNumber: 1,
    closedCrates: [],
    pickedBy: null,
    startedAt: null,
    completedAt: null,
    completedBy: null,
  };
}

function getEssentialsPickingRecord(state, stopName, order) {
  const key = pickingKeyFor(stopName);
  if (!state.essentialsPicking) state.essentialsPicking = {};
  const existing = state.essentialsPicking[key];
  if (shouldStartNewPickingRecord(existing, order)) {
    state.essentialsPicking[key] = newWorkflowPickingRecord(order);
  } else {
    existing.orderId = order.orderId;
    existing.orderName = order.orderName;
  }
  const record = state.essentialsPicking[key];
  for (const field of ["itemStatus", "itemNotes", "itemPickedQty", "itemScannedCount", "itemCrateNumber", "itemCrateBreakdown"]) {
    if (!record[field]) record[field] = {};
  }
  if (!record.currentCrateNumber) record.currentCrateNumber = 1;
  if (!record.closedCrates) record.closedCrates = [];
  if (record.startedAt === undefined) record.startedAt = null;
  return record;
}

function getWorkflowPickingRecord(state, stopName, order, workflow) {
  return workflow === "essentials"
    ? getEssentialsPickingRecord(state, stopName, order)
    : getPickingRecord(state, stopName, order);
}

function pickingWorkflowContext(req, state, key, sourceOrder) {
  const workflow = normalizedPickingWorkflow((req.body && req.body.workflow) || req.query.workflow);
  const order = orderForPickingWorkflow(sourceOrder, workflow);
  const record = getWorkflowPickingRecord(state, key, order, workflow);
  return { workflow, order, record };
}

function completionView(state, key, source) {
  const store=canonicalStore(key);
  const current = record => record?.orderId===source.orderId ? record : null;
  const completion=workflowCompletion(source,current(state.picking[key]),current(state.essentialsPicking?.[key]),ESSENTIALS_SEPARATION_ENABLED);
  const shipment=store ? completionFulfillment.status(store,source.orderId) : null;
  const identityWarnings=store?foodIdentity.preflight(source.lineItems.filter(item=>!essentialsTypeFor(item))):[];
  return {...completion,shipment,identityWarnings,shopifyStatus:shipment?.status || (source.shopifyFulfilled?'fulfilled':'not_confirmed'),
    receivingStatus:'Store confirmation and Shopify correction proof are separate from picking completion'};
}

// This records a warehouse decision, not a receipt or inventory adjustment.
app.post('/api/picking-case-backorder', async(req,res)=>{
  try {
    const key=pickingKeyFor(req.body.stopName||'');
    const source=(await fetchTodaysStopOrders()).byStopName[key];
    if(!source || !canonicalStore(key) || source.isB2B || source.retainedAfterFulfillment) throw Error('An active POS store order is required');
    if(req.body.orderId!==source.orderId) return res.status(409).json({error:'Order changed. Reload; your saved progress is preserved.'});
    const state=loadState(), {workflow,order,record}=pickingWorkflowContext(req,state,key,source);
    if(workflow!=='essentials' || record.completedAt || completionFulfillment.status(canonicalStore(key),source.orderId)) throw Error('This shipment is locked; use completion status instead of changing its counts');
    const index=Number(req.body.itemIndex), item=order.lineItems[index];
    if(!item || !Number.isSafeInteger(index) || req.body.itemKey!==lineItemKey(item)) throw Error('Exact case item required');
    const scanned=Number(readItemState(record.itemScannedCount,item,index)||0);
    record.caseBackorders ||= {};
    if(req.body.cancel===true) {
      delete record.caseBackorders[lineItemKey(item)];
      record.itemStatus[lineItemKey(item)]=scanned>=item.quantity?'picked':'not_picked';
      delete record.itemPickedQty[lineItemKey(item)];
    } else {
      if(req.body.confirmBackorder!==true || req.body.scanned!==scanned) throw Error('Confirm the current scanned count and backorder quantity');
      record.caseBackorders[lineItemKey(item)]=backorderDecision(source.orderId,item,scanned,record.pickedBy);
      record.itemStatus[lineItemKey(item)]=scanned?'partial':'missing';
      record.itemPickedQty[lineItemKey(item)]=scanned;
    }
    saveState(state);
    res.json({ok:true});
  }catch(e){res.status(409).json({error:e.message});}
});

// A completion retry must never reopen/reset or rescan an already submitted
// shipment. This guard is limited to local POS orders; B2B is unchanged.
app.use('/api', async(req,res,next)=>{
  if(req.method!=='POST' || !/^\/picking-(item|case|scan|reopen|reset-order|reopen-crate|new-crate|close-crate|set-picker)$/.test(req.path)) return next();
  try {
    const key=pickingKeyFor(req.body.stopName||''), store=canonicalStore(key);
    if(!store) return next();
    const source=(await fetchTodaysStopOrders()).byStopName[key];
    if(source && completionFulfillment.status(store,source.orderId)) return res.status(409).json({error:'Shipment counts are saved and locked. Use Retry / check Shopify status; do not restart or rescan this shipment.'});
    return next();
  }catch(e){return res.status(409).json({error:e.message});}
});

app.post('/api/picking-retry-completion',async(req,res)=>{
  try {
    const store=canonicalStore(req.body.stopName), saved=store&&completionFulfillment.status(store,req.body.orderId);
    if(!saved) return res.status(404).json({error:'No saved completion found for that exact order'});
    const shipment=await completionFulfillment.run(saved.key);
    if(shipment.status==='fulfilled') markArchivedOrderFulfilled(pickingKeyFor(req.body.stopName),req.body.orderId);
    res.json({ok:true,shipment});
  }catch(e){res.status(409).json({error:e.message});}
});

// Whether a given crate has ANYTHING physically in it yet — used to
// block "New Crate" on an empty box and to size crateCount for the
// driver/receiving side. Split-aware: checks the real per-crate
// breakdown first (covers a large item scanned across multiple crates),
// then falls back to itemCrateNumber for manually-toggled items, which
// are never split (a tap-to-pick is one instant, one crate).
function crateHasAnyItems(record, crateNumber) {
  const breakdown = record.itemCrateBreakdown || {};
  for (const idx in breakdown) {
    if ((breakdown[idx][crateNumber] || 0) > 0) return true;
  }
  return Object.values(record.itemCrateNumber || {}).includes(crateNumber);
}

// How many units of one line item are physically in a specific crate.
// Split-aware for scanned items (real per-crate breakdown); a manually
// toggled item was never split, so it's either entirely in whichever
// crate itemCrateNumber points at, or not in this crate at all.
function crateQtyForItem(record, idx, item, crateNumber) {
  const breakdown = readItemState(record.itemCrateBreakdown, item, idx);
  if (breakdown && breakdown[crateNumber]) return breakdown[crateNumber];
  const crateNum = readItemState(record.itemCrateNumber, item, idx);
  if (crateNum === crateNumber) {
    const status = readItemState(record.itemStatus, item, idx);
    if (status === "partial") return readItemState(record.itemPickedQty, item, idx) || 0;
    if (status === "picked") return item.quantity;
  }
  return 0;
}

// Finds which route a given stop belongs to, and that route's display
// name — used on crate labels so a driver can see "Route #1" at a glance.
function routeInfoForStop(stopName) {
  const key = stopName.toLowerCase();
  for (const route of ROUTES) {
    if (route.stops.some((s) => s.name.toLowerCase() === key)) {
      return { routeName: route.name, routeTime: route.time };
    }
  }
  const b2bRoutes = B2B_ROUTES.filter((route) =>
    route.stops.some((s) => s.name.toLowerCase() === key)
  );
  if (b2bRoutes.length === 1) {
    return { routeName: `Out of State · ${b2bRoutes[0].name}`, routeTime: "" };
  }
  if (b2bRoutes.length > 1) {
    return { routeName: "Out of State", routeTime: "" };
  }
  return { routeName: "", routeTime: "" };
}

// Every real stop across every route, in a fixed order — this is the
// full known universe of stores we ever print labels for.
const ALL_STOP_NAMES = [...new Map(
  ROUTES.concat(B2B_ROUTES).flatMap((route) => route.stops)
    .filter((stop) => !stop.isServiceStop)
    .map((stop) => [stop.name.toLowerCase(), stop.name])
).values()];

const CRATE_PATTERN_TYPES = ["diagonal", "dots", "crosshatch", "chevron", "vertical", "horizontal", "brick", "waves"];

// Stable, unique destination code plus a secondary monochrome pattern.
// Include B2B stops as well as Long Island stops; Meriden, Brookfield and
// Fishkill must remain distinct even when two destinations share an address.
function buildStoreIdentities(allStopNames) {
  const identities = {};
  const usedCodes = new Set();
  allStopNames.forEach((name, idx) => {
    const letters = name.toUpperCase().replace(/[^A-Z]/g, "");
    const base = letters.slice(0, 3) || "STO";
    let monogram = base;
    let suffix = 2;
    while (usedCodes.has(monogram)) monogram = base + suffix++;
    usedCodes.add(monogram);
    const specialPatterns = { meriden: "diagonal", brookfield: "dots", fishkill: "chevron" };
    identities[name.toLowerCase()] = {
      monogram,
      pattern: specialPatterns[name.toLowerCase()] || CRATE_PATTERN_TYPES[idx % CRATE_PATTERN_TYPES.length],
      index: idx,
    };
  });
  return identities;
}

const STORE_IDENTITIES = buildStoreIdentities(ALL_STOP_NAMES);

function storeIdentityFor(stopName) {
  return (
    STORE_IDENTITIES[stopName.toLowerCase()] || {
      monogram: stopName.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3),
      pattern: "diagonal",
    }
  );
}

// Draws one of the 8 black-ink-only fill patterns into a rectangular
// area — this is what gives each store's label a distinct "texture,"
// readable even on a printer with zero color capability.
function drawPattern(doc, pattern, x, y, width, height) {
  doc.save();
  doc.rect(x, y, width, height).clip();
  doc.fillColor("#111111").strokeColor("#111111");

  if (pattern === "diagonal") {
    for (let i = -height; i < width; i += 10) {
      doc.moveTo(x + i, y + height).lineTo(x + i + height, y).lineWidth(2.5).stroke();
    }
  } else if (pattern === "dots") {
    for (let dy = 6; dy < height; dy += 12) {
      for (let dx = 6; dx < width; dx += 12) {
        doc.circle(x + dx, y + dy, 2.2).fill();
      }
    }
  } else if (pattern === "crosshatch") {
    for (let i = -height; i < width; i += 12) {
      doc.moveTo(x + i, y + height).lineTo(x + i + height, y).lineWidth(1.3).stroke();
      doc.moveTo(x + i, y).lineTo(x + i + height, y + height).lineWidth(1.3).stroke();
    }
  } else if (pattern === "chevron") {
    for (let cy = y; cy < y + height; cy += 10) {
      for (let cx = x; cx < x + width; cx += 16) {
        doc.moveTo(cx, cy + 8).lineTo(cx + 8, cy).lineTo(cx + 16, cy + 8).lineWidth(2).stroke();
      }
    }
  } else if (pattern === "vertical") {
    for (let i = x; i < x + width; i += 9) {
      doc.moveTo(i, y).lineTo(i, y + height).lineWidth(3).stroke();
    }
  } else if (pattern === "horizontal") {
    for (let i = y; i < y + height; i += 9) {
      doc.moveTo(x, i).lineTo(x + width, i).lineWidth(3).stroke();
    }
  } else if (pattern === "brick") {
    let row = 0;
    for (let by = y; by < y + height; by += 10) {
      const offset = row % 2 === 0 ? 0 : 12;
      for (let bx = x - 12; bx < x + width; bx += 24) {
        doc.rect(bx + offset, by, 20, 8).lineWidth(1.3).stroke();
      }
      row++;
    }
  } else if (pattern === "waves") {
    for (let wy = y; wy < y + height + 10; wy += 10) {
      doc.moveTo(x, wy);
      for (let wx = x; wx < x + width; wx += 10) {
        doc.quadraticCurveTo(wx + 5, wy - 5, wx + 10, wy);
      }
      doc.lineWidth(1.6).stroke();
    }
  }

  doc.restore();
}

// List every stop that has an order in the current window, with picking
// progress, so the crew can see what's left to do at a glance.
app.get("/api/picking-list", async (req, res) => {
  try {
    const cache = await fetchTodaysStopOrders();
    const state = loadState();
    const workflow = normalizedPickingWorkflow(req.query.workflow);
    const list = Object.entries(cache.byStopName).map(([key, sourceOrder]) => {
      const order = orderForPickingWorkflow(sourceOrder, workflow);
      const record = getWorkflowPickingRecord(state, key, order, workflow);
      const statuses = order.lineItems.map((item, idx) => readItemState(record.itemStatus, item, idx) || "not_picked");
      const pickedCount = statuses.filter((s) => s === "picked").length;
      const missingCount = statuses.filter((s) => s === "missing").length;
      const totalItems = order.lineItems.length;
      const unitProgress = pickingUnitProgress(record, order.lineItems);
      return {
        stopName: key,
        orderName: order.orderName,
        orderId: order.orderId,
        orderCount: order.orderCount || 1,
        orders: order.orders || [{ name: order.orderName, createdAt: order.createdAt }],
        totalItems,
        pickedCount,
        missingCount,
        ...unitProgress,
        isComplete: Boolean(record.completedAt),
        isB2B: Boolean(order.isB2B),
        pickedBy: record.pickedBy,
        completedAt: record.completedAt,
        retainedAfterFulfillment: Boolean(order.retainedAfterFulfillment),
        shopifyFulfilled: Boolean(order.shopifyFulfilled),
        deliveryComplete: Boolean(order.deliveryComplete),
        completion: completionView(state,key,sourceOrder),
      };
    }).filter((entry) => entry.totalItems > 0);
    saveState(state); // persist any freshly-seeded records
    res.json({ stops: list, workflow, configured: Boolean(SHOP_DOMAIN && SHOPIFY_TOKEN) });
  } catch (err) {
    res.json({ stops: [], configured: false, error: err.message });
  }
});

// Full detail for one stop's order — line items plus current pick status
app.get("/api/picking-order/:stopName", async (req, res) => {
  try {
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(decodeURIComponent(req.params.stopName));
    const sourceOrder = cache.byStopName[key];
    if (!sourceOrder) return res.status(404).json({ error: "No order found for this stop." });

    const state = loadState();
    const { workflow, order, record } = pickingWorkflowContext(req, state, key, sourceOrder);
    if (order.lineItems.length === 0) {
      return res.status(404).json({ error: workflow === "essentials" ? "No Essentials items found for this order." : "No food items found for this order." });
    }
    saveState(state);

    res.json({
      stopName: key,
      orderName: order.orderName,
      orderId: order.orderId,
      createdAt: order.createdAt,
      orderCount: order.orderCount || 1,
      orders: order.orders || [{ name: order.orderName, createdAt: order.createdAt }],
      lineItems: order.lineItems,
      displayIndices: workflow !== "essentials"
        ? mealDisplayIndices(order.lineItems, await loadLocationIndex())
        : undefined,
      // Converted from the server's internal stable-item-key storage
      // back to the index-keyed shape the frontend has always expected
      // — the wire contract stays exactly the same, only the internal
      // storage key changed (see lineItemKey/toIndexKeyedDict above).
      itemStatus: toIndexKeyedDict(record.itemStatus, order.lineItems),
      itemNotes: toIndexKeyedDict(record.itemNotes, order.lineItems),
      itemPickedQty: toIndexKeyedDict(record.itemPickedQty, order.lineItems),
      itemScannedCount: toIndexKeyedDict(record.itemScannedCount, order.lineItems),
      caseBackorders: toIndexKeyedDict(record.caseBackorders, order.lineItems),
      completion: completionView(state,key,sourceOrder),
      itemCrateNumber: toIndexKeyedDict(record.itemCrateNumber, order.lineItems),
      itemCrateBreakdown: toIndexKeyedDict(record.itemCrateBreakdown, order.lineItems),
      currentCrateNumber: record.currentCrateNumber,
      closedCrates: record.closedCrates,
      isB2B: Boolean(order.isB2B),
      pickedBy: record.pickedBy,
      pickedByPhoto: record.pickedBy ? pickerPhotoFor(record.pickedBy) : null,
      completedAt: record.completedAt,
      completedBy: record.completedBy,
      retainedAfterFulfillment: Boolean(order.retainedAfterFulfillment),
      shopifyFulfilled: Boolean(order.shopifyFulfilled),
      fulfilledAt: order.fulfilledAt || null,
      workflow,
      pickers: PICKERS,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update one item's pick status: not_picked -> picked -> missing -> not_picked
app.post("/api/picking-item", async (req, res) => {
  try {
    const { stopName, itemIndex, status, note, pickedQty } = req.body;
    if (!stopName || itemIndex === undefined || !status) {
      return res.status(400).json({ error: "stopName, itemIndex, and status required" });
    }
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(stopName);
    const sourceOrder = cache.byStopName[key];
    if (!sourceOrder) return res.status(404).json({ error: "No order found for this stop." });
    if (sourceOrder.retainedAfterFulfillment) return res.status(409).json({ error: "This order is fulfilled and locked for delivery." });

    const state = loadState();
    const { workflow, order, record } = pickingWorkflowContext(req, state, key, sourceOrder);

    const item = order.lineItems[itemIndex];
    if (!item) {
      return res.status(400).json({ error: "Invalid itemIndex for this order." });
    }
    const itemKey = lineItemKey(item);

    if (!record.startedAt) {
      record.startedAt = new Date().toISOString();
    }
    record.itemStatus[itemKey] = status;
    if (note !== undefined) {
      record.itemNotes[itemKey] = note;
    }
    if (status === "partial") {
      if (pickedQty === undefined) {
        return res.status(400).json({ error: "pickedQty required when status is partial" });
      }
      record.itemPickedQty[itemKey] = pickedQty;
      record.itemScannedCount[itemKey] = pickedQty;
    } else {
      // Clear any stale partial-quantity value once the item is no longer partial
      delete record.itemPickedQty[itemKey];
      if (status === "picked") {
        // Manually tapped fully picked (not via scanning) — treat as
        // fully accounted for so a later scan doesn't re-open it.
        record.itemScannedCount[itemKey] = item.quantity;
      } else if (status === "not_picked") {
        // Cycled back to the start — clear scan progress so a fresh
        // scan-count cycle can begin cleanly.
        delete record.itemScannedCount[itemKey];
      } else if (status === "missing" && workflow === "orders" && canonicalStore(key)) {
        record.itemScannedCount[itemKey] = 0;
      }
    }
    if (workflow !== "essentials" && (status === "picked" || status === "partial")) {
      // Physically going into a box right now — tag it with whichever
      // crate is currently active. A manual tap is one instant, all-
      // at-once action, so unlike a multi-scan item it can never
      // legitimately be split across crates — this fully replaces any
      // prior breakdown for this item rather than adding to it.
      record.itemCrateNumber[itemKey] = record.currentCrateNumber;
      const qtyInCrate = status === "partial" ? (pickedQty || 0) : item.quantity;
      record.itemCrateBreakdown[itemKey] = { [record.currentCrateNumber]: qtyInCrate };
    } else {
      // Missing/not_picked items never go in a physical crate
      delete record.itemCrateNumber[itemKey];
      delete record.itemCrateBreakdown[itemKey];
    }
    // Also clear out any legacy numeric-index entry for this same item
    // so a record spanning the stable-key migration doesn't keep a
    // stale duplicate lying around once the item's been touched again.
    delete record.itemStatus[itemIndex];
    delete record.itemNotes[itemIndex];
    delete record.itemPickedQty[itemIndex];
    delete record.itemScannedCount[itemIndex];
    delete record.itemCrateNumber[itemIndex];
    delete record.itemCrateBreakdown[itemIndex];
    saveState(state);
    res.json({
      ok: true,
      itemStatus: toIndexKeyedDict(record.itemStatus, order.lineItems),
      itemNotes: toIndexKeyedDict(record.itemNotes, order.lineItems),
      itemPickedQty: toIndexKeyedDict(record.itemPickedQty, order.lineItems),
      itemScannedCount: toIndexKeyedDict(record.itemScannedCount, order.lineItems),
      itemCrateNumber: toIndexKeyedDict(record.itemCrateNumber, order.lineItems),
      itemCrateBreakdown: toIndexKeyedDict(record.itemCrateBreakdown, order.lineItems),
      currentCrateNumber: record.currentCrateNumber,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Essentials are shipped as their own physical cases, not packed into route
// crates. Most warehouse cases do not have manufacturer barcodes, so this
// endpoint is the deliberate one-tap equivalent of one successful scan:
// exactly one case is counted and the browser receives one idempotent label
// job ID. It can never mark the full ordered quantity in a single tap.
app.post("/api/picking-case", async (req, res) => {
  try {
    const { stopName, itemIndex } = req.body;
    if (!stopName || itemIndex === undefined) {
      return res.status(400).json({ error: "stopName and itemIndex required" });
    }
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(stopName);
    const sourceOrder = cache.byStopName[key];
    if (!sourceOrder) return res.status(404).json({ error: "No order found for this stop." });
    if (sourceOrder.retainedAfterFulfillment) return res.status(409).json({ error: "This order is fulfilled and locked for delivery." });

    const state = loadState();
    const { workflow, order, record } = pickingWorkflowContext(req, state, key, sourceOrder);
    if (workflow !== "essentials") {
      return res.status(400).json({ error: "Manual case taps are only available in Essentials Picking." });
    }
    if (!record.pickedBy) {
      return res.status(400).json({ error: "Select who's picking this order first." });
    }
    const item = order.lineItems[Number(itemIndex)];
    if (!item) return res.status(400).json({ error: "Invalid itemIndex for this order." });
    const itemKey = lineItemKey(item);
    const currentStatus = readItemState(record.itemStatus, item, Number(itemIndex)) || "not_picked";
    const priorCount = Number(readItemState(record.itemScannedCount, item, Number(itemIndex))) || 0;
    if (currentStatus === "missing" || currentStatus === "partial") {
      return res.status(409).json({ error: "This item is already marked short or missing. Reopen it before adding a case." });
    }
    if (currentStatus === "picked" || priorCount >= item.quantity) {
      return res.status(409).json({ error: "All ordered cases for this item are already labeled." });
    }

    if (!record.startedAt) record.startedAt = new Date().toISOString();
    const caseNumber = priorCount + 1;
    record.itemScannedCount[itemKey] = caseNumber;
    record.itemStatus[itemKey] = caseNumber >= item.quantity ? "picked" : "not_picked";
    delete record.itemCrateNumber[itemKey];
    delete record.itemCrateBreakdown[itemKey];
    delete record.itemStatus[itemIndex];
    delete record.itemScannedCount[itemIndex];
    delete record.itemCrateNumber[itemIndex];
    delete record.itemCrateBreakdown[itemIndex];
    saveState(state);

    const caseLabelJobId = `ess-${crypto.createHash("sha256").update([
      sourceOrder.orderId,
      itemKey,
      caseNumber,
      record.startedAt,
    ].join("|")).digest("hex").slice(0, 24)}`;
    res.json({
      ok: true,
      matched: true,
      itemIndex: Number(itemIndex),
      itemTitle: item.title,
      scannedCount: caseNumber,
      totalQty: item.quantity,
      caseLabelJobId,
      status: record.itemStatus[itemKey],
      itemStatus: toIndexKeyedDict(record.itemStatus, order.lineItems),
      itemScannedCount: toIndexKeyedDict(record.itemScannedCount, order.lineItems),
      itemCrateNumber: {},
      itemCrateBreakdown: {},
      currentCrateNumber: record.currentCrateNumber,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A single barcode scan represents ONE physical unit — not the whole
// line item. This increments a per-item running count and only marks
// the item fully "picked" once the scanned count reaches the actual
// ordered quantity. This is what makes scanning genuinely verify a
// count, not just verify "yes, this is the right product."
app.post("/api/picking-scan", async (req, res) => {
  try {
    const { stopName, scannedCode } = req.body;
    if (!stopName || !scannedCode) {
      return res.status(400).json({ error: "stopName and scannedCode required" });
    }
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(stopName);
    const sourceOrder = cache.byStopName[key];
    if (!sourceOrder) return res.status(404).json({ error: "No order found for this stop." });
    if (sourceOrder.retainedAfterFulfillment) return res.status(409).json({ error: "This order is fulfilled and locked for delivery." });

    const state = loadState();
    const { workflow, order, record } = pickingWorkflowContext(req, state, key, sourceOrder);
    // A scan with nobody assigned means it either happened before the
    // picker chose their name, or the client's local state is stale — in
    // both cases the scan should not silently count, and the picker
    // needs a clear signal (not just nothing visibly happening).
    if (!record.pickedBy) {
      return res.json({ ok: true, matched: false, needsPicker: true });
    }
    if (!record.startedAt) {
      record.startedAt = new Date().toISOString();
    }

    const code = scannedCode.trim();
    // Normalize only deterministic UPC/EAN representation differences:
    // NETUM may omit UPC-A's check digit, while either the scanner or
    // Shopify may include an EAN-13 leading zero. Matching below still
    // requires an exact resulting value from the active order.
    const matchingCode=item=>barcodeMatches(code,Array.isArray(item.scanCodes)?item.scanCodes:[item.scanCode||item.sku||'']);
    if(canonicalStore(key)&&sourceOrder.lineItems.filter(matchingCode).length>1){
      return res.json({ok:true,matched:false,ambiguous:true});
    }
    let matchIdx = -1;
    for (let i = 0; i < order.lineItems.length; i++) {
      const item = order.lineItems[i];
      const expectedCodes = Array.isArray(item.scanCodes)
        ? item.scanCodes
        : [(item.scanCode || item.sku || "").trim()];
      const currentStatus = readItemState(record.itemStatus, item, i) || "not_picked";
      const scannedSoFar = readItemState(record.itemScannedCount, item, i) || 0;
      const alreadyResolved = currentStatus === "picked" || currentStatus === "missing" || currentStatus === "partial";
      if (barcodeMatches(code, expectedCodes) && !alreadyResolved && scannedSoFar < item.quantity) {
        matchIdx = i;
        break;
      }
    }

    if (matchIdx === -1) {
      const alreadyResolvedMatch = order.lineItems.some((item, i) => {
        const expectedCodes = Array.isArray(item.scanCodes)
          ? item.scanCodes
          : [(item.scanCode || item.sku || "").trim()];
        const s = readItemState(record.itemStatus, item, i) || "not_picked";
        return barcodeMatches(code, expectedCodes) && (s === "picked" || s === "missing" || s === "partial");
      });
      // Log every miss so a real "this barcode doesn't match anything on
      // this order" case leaves a trace in the Railway logs instead of
      // vanishing silently — nothing shown to the picker, just something
      // we can look up after the fact if a scan keeps failing.
      console.log(`[picking-scan MISS] stop=${key} code=${JSON.stringify(code)} alreadyResolved=${alreadyResolvedMatch}`);
      return res.json({ ok: true, matched: false, alreadyResolved: alreadyResolvedMatch });
    }

    const item = order.lineItems[matchIdx];
    const matchKey = lineItemKey(item);
    const priorScanned = readItemState(record.itemScannedCount, item, matchIdx) || 0;
    record.itemScannedCount[matchKey] = priorScanned + 1;
    const scannedNow = record.itemScannedCount[matchKey];
    if (workflow !== "essentials") {
      // Food units are physically packed into route crates. Essentials are
      // already their own cases, so they intentionally never enter this
      // crate accounting path and receive a 3x1 label per scan instead.
      const priorBreakdown = readItemState(record.itemCrateBreakdown, item, matchIdx) || {};
      record.itemCrateBreakdown[matchKey] = { ...priorBreakdown };
      record.itemCrateBreakdown[matchKey][record.currentCrateNumber] =
        (record.itemCrateBreakdown[matchKey][record.currentCrateNumber] || 0) + 1;
      record.itemCrateNumber[matchKey] = record.currentCrateNumber;
    } else {
      delete record.itemCrateNumber[matchKey];
      delete record.itemCrateBreakdown[matchKey];
    }
    let newStatus = "not_picked";
    if (scannedNow >= item.quantity) {
      newStatus = "picked";
    }
    record.itemStatus[matchKey] = newStatus;
    // Clear any legacy numeric-index entry for this item now that it's
    // been touched and re-written under its stable key.
    delete record.itemStatus[matchIdx];
    delete record.itemScannedCount[matchIdx];
    delete record.itemCrateNumber[matchIdx];
    delete record.itemCrateBreakdown[matchIdx];
    saveState(state);

    res.json({
      ok: true,
      matched: true,
      itemIndex: matchIdx,
      itemTitle: item.title,
      scannedCount: scannedNow,
      totalQty: item.quantity,
      caseLabelJobId: workflow === "essentials"
        ? `ess-${crypto.createHash("sha256").update([
            sourceOrder.orderId,
            matchKey,
            scannedNow,
            record.startedAt,
          ].join("|")).digest("hex").slice(0, 24)}`
        : null,
      status: newStatus,
      itemStatus: toIndexKeyedDict(record.itemStatus, order.lineItems),
      itemScannedCount: toIndexKeyedDict(record.itemScannedCount, order.lineItems),
      itemCrateNumber: toIndexKeyedDict(record.itemCrateNumber, order.lineItems),
      itemCrateBreakdown: toIndexKeyedDict(record.itemCrateBreakdown, order.lineItems),
      currentCrateNumber: record.currentCrateNumber,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Closes out the crate currently being filled (marking it ready for its
// label to print) and starts tracking a fresh crate for whatever gets
// picked next. Returns the closed crate's number so the frontend can
// immediately open that crate's label PDF.
app.post("/api/picking-new-crate", async (req, res) => {
  try {
    const { stopName } = req.body;
    if (!stopName) return res.status(400).json({ error: "stopName required" });
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(stopName);
    const sourceOrder = cache.byStopName[key];
    if (!sourceOrder) return res.status(404).json({ error: "No order found for this stop." });
    if (sourceOrder.retainedAfterFulfillment) return res.status(409).json({ error: "This order is fulfilled and locked for delivery." });

    const state = loadState();
    const { workflow, record } = pickingWorkflowContext(req, state, key, sourceOrder);
    if (workflow === "essentials") {
      return res.status(400).json({ error: "Essentials are labeled as individual cases and do not use crates." });
    }

    const closedCrateNumber = record.currentCrateNumber;
    const hasItemsInCrate = crateHasAnyItems(record, closedCrateNumber);
    if (!hasItemsInCrate) {
      return res.status(400).json({ error: "This crate is empty — pick at least one item before starting a new crate." });
    }

    record.closedCrates.push(closedCrateNumber);
    // NOT closedCrateNumber + 1 — a picker can reopen an earlier closed
    // crate to fix it (see /api/picking-reopen-crate below), close it
    // again, and by then higher-numbered crates may already exist.
    // Always resume from the true highest crate number seen so far, or
    // this would hand out a crate number that's already in use and
    // silently merge two different physical boxes into one record.
    record.currentCrateNumber = Math.max(0, ...record.closedCrates) + 1;
    saveState(state);
    res.json({ ok: true, closedCrateNumber, currentCrateNumber: record.currentCrateNumber });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reopen an already-closed crate so a picker can add items to it, pull
// items out of it, or fix a mistake — while it's still physically sitting
// in the fridge/warehouse, not yet loaded onto the van. This just moves
// the "currently packing" pointer back to that crate number; every
// existing pick/scan/remove action already writes to whichever crate
// number is "current," so nothing else has to change for edits to land
// in the right place. Tapping "New Crate" again re-closes it (and
// reprints its label with whatever changed) through the normal path.
app.post("/api/picking-reopen-crate", async (req, res) => {
  try {
    const { stopName, crateNumber } = req.body;
    if (!stopName || crateNumber === undefined) {
      return res.status(400).json({ error: "stopName and crateNumber required" });
    }
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(stopName);
    const sourceOrder = cache.byStopName[key];
    if (!sourceOrder) return res.status(404).json({ error: "No order found for this stop." });
    if (sourceOrder.retainedAfterFulfillment) return res.status(409).json({ error: "This order is fulfilled and locked for delivery." });

    const state = loadState();
    const { workflow, record } = pickingWorkflowContext(req, state, key, sourceOrder);
    if (workflow === "essentials") {
      return res.status(400).json({ error: "Essentials are labeled as individual cases and do not use crates." });
    }
    const targetCrate = Number(crateNumber);

    if (!record.closedCrates.includes(targetCrate)) {
      return res.status(400).json({ error: "That crate isn't closed — nothing to reopen." });
    }

    // Whatever crate is active right now has to go somewhere first — if
    // it already has real items in it, close it out properly (same rule
    // /api/picking-new-crate and finish-order already use) so those
    // items don't silently become untracked once the pointer moves.
    if (
      record.currentCrateNumber !== targetCrate &&
      crateHasAnyItems(record, record.currentCrateNumber) &&
      !record.closedCrates.includes(record.currentCrateNumber)
    ) {
      record.closedCrates.push(record.currentCrateNumber);
    }

    record.closedCrates = record.closedCrates.filter((c) => c !== targetCrate);
    record.currentCrateNumber = targetCrate;
    saveState(state);
    res.json({ ok: true, closedCrates: record.closedCrates, currentCrateNumber: record.currentCrateNumber });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Assign which employee is working this order — tracked for accountability
app.post("/api/picking-set-picker", async (req, res) => {
  try {
    const { stopName, picker } = req.body;
    if (!stopName) return res.status(400).json({ error: "stopName required" });
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(stopName);
    const sourceOrder = cache.byStopName[key];
    if (!sourceOrder) return res.status(404).json({ error: "No order found for this stop." });
    if (sourceOrder.retainedAfterFulfillment) return res.status(409).json({ error: "This order is fulfilled and locked for delivery." });

    const state = loadState();
    const { record } = pickingWorkflowContext(req, state, key, sourceOrder);
    record.pickedBy = picker || null;
    if (picker && !record.startedAt) {
      record.startedAt = new Date().toISOString();
    }
    saveState(state);
    res.json({ ok: true, pickedBy: record.pickedBy, pickedByPhoto: record.pickedBy ? pickerPhotoFor(record.pickedBy) : null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= AUTO-FULFILLMENT =================
// Once a pick is finished on Route Board, mark the REAL underlying
// Shopify order(s) fulfilled automatically — replaces the old fully-
// manual "pick here, then separately go fulfill in Shopify" step
// (Tony, 9/2026). A merged multi-order stop needs its own fulfillment
// call per real Shopify order (fulfillmentCreate only ever fulfills
// fulfillment orders belonging to one order at a time), so this runs
// once per order.orders entry, never assuming a stop is just one order.
//
// notifyCustomer is explicitly set to false. Shopify's own default is
// already false, but it's spelled out here on purpose: silently
// emailing a customer "your order has shipped" the instant fridge-crew
// picking finishes — potentially hours before the van actually leaves
// — would be wrong. This only updates Shopify's internal fulfillment
// status; no customer-facing notification goes out.
async function fulfillShopifyOrder(shopifyOrderId) {
  const data = await shopifyGraphQL(
    `query($id: ID!) {
      order(id: $id) {
        id
        name
        displayFulfillmentStatus
        fulfillmentOrders(first: 10) {
          edges { node { id status } }
        }
      }
    }`,
    { id: shopifyOrderId }
  );
  const ord = data && data.order;
  if (!ord) {
    return { orderId: shopifyOrderId, ok: false, error: "Order not found in Shopify." };
  }
  // SCHEDULED (deferred until a future fulfill_at) and ON_HOLD orders
  // would just bounce back a userError if fulfillmentCreate were called
  // on them right now — only OPEN/IN_PROGRESS are actually fulfillable
  // in the moment picking finishes.
  const fulfillableFOs = (ord.fulfillmentOrders.edges || [])
    .map((e) => e.node)
    .filter((fo) => fo.status === "OPEN" || fo.status === "IN_PROGRESS");
  if (fulfillableFOs.length === 0) {
    // Only treat this as success when Shopify itself confirms the order
    // is fulfilled. SCHEDULED, ON_HOLD, or another non-fulfillable state
    // must remain visible on the board instead of being hidden early.
    if (ord.displayFulfillmentStatus === "FULFILLED") {
      return { orderId: shopifyOrderId, orderName: ord.name, ok: true, skipped: true };
    }
    return {
      orderId: shopifyOrderId,
      orderName: ord.name,
      ok: false,
      error: `Shopify fulfillment is ${ord.displayFulfillmentStatus || "not ready"}; the order remains on the board.`,
    };
  }
  const mutationData = await shopifyGraphQL(
    `mutation($fulfillment: FulfillmentInput!) {
      fulfillmentCreate(fulfillment: $fulfillment) {
        fulfillment { id status }
        userErrors { field message }
      }
    }`,
    {
      fulfillment: {
        notifyCustomer: false,
        lineItemsByFulfillmentOrder: fulfillableFOs.map((fo) => ({ fulfillmentOrderId: fo.id })),
      },
    }
  );
  const result = mutationData.fulfillmentCreate;
  if (result.userErrors && result.userErrors.length > 0) {
    return { orderId: shopifyOrderId, orderName: ord.name, ok: false, error: result.userErrors.map((e) => e.message).join("; ") };
  }
  return { orderId: shopifyOrderId, orderName: ord.name, ok: true, fulfillmentId: result.fulfillment && result.fulfillment.id };
}

async function autoFulfillPickedOrders(order) {
  const realOrders = (order.orders || []).filter((o) => o.id);
  const results = [];
  for (const o of realOrders) {
    try {
      results.push(await fulfillShopifyOrder(o.id));
    } catch (err) {
      console.error(`[auto-fulfill] failed for order ${o.name || o.id}:`, err.message);
      results.push({ orderId: o.id, orderName: o.name, ok: false, error: err.message });
    }
  }
  return results;
}

// Locks an order as finished — but ONLY if every single line item has
// been explicitly marked Picked or Missing. This is the actual fix for
// "forgotten" items: nothing can silently slip through untouched.
app.post("/api/picking-finish", async (req, res) => {
  try {
    const { stopName } = req.body;
    if (!stopName) return res.status(400).json({ error: "stopName required" });
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(stopName);
    const sourceOrder = cache.byStopName[key];
    if (!sourceOrder) return res.status(404).json({ error: "No order found for this stop." });
    if (sourceOrder.retainedAfterFulfillment) return res.status(409).json({ error: "This order is fulfilled and locked for delivery." });
    const store=canonicalStore(key);
    if(store && req.body.orderId!==sourceOrder.orderId) return res.status(409).json({error:'Order changed or the app needs a reload. Saved picking progress is preserved; reload before finishing.'});

    const priorShipment=store&&completionFulfillment.status(store,sourceOrder.orderId);
    if(priorShipment) {
      const shipment=await completionFulfillment.run(priorShipment.key);
      const state=loadState(),workflow=normalizedPickingWorkflow(req.body.workflow);
      const record=workflow==='essentials'?state.essentialsPicking?.[key]:state.picking[key];
      if(shipment.status==='fulfilled') markArchivedOrderFulfilled(key,sourceOrder.orderId);
      return res.json({ok:true,completedAt:record?.completedAt,completedBy:record?.completedBy,
        finalCrateNumber:null,workflow,shipment,fulfillment:shipment.orders,completion:completionView(state,key,sourceOrder),waitingForWorkflow:null});
    }

    const foodPilot = Boolean(store) && !sourceOrder.isB2B;
    if (foodPilot && !await foodShipmentReady()) {
      return res.status(503).json({error:'POS shipment is waiting for the compatible receiving service. Picking progress is saved.'});
    }

    const state = loadState();
    const { workflow, order, record } = pickingWorkflowContext(req, state, key, sourceOrder);

    if (!record.pickedBy) {
      return res.status(400).json({ error: "Select who's picking this order first." });
    }

    const outstanding = order.lineItems
      .map((item, idx) => ({
        idx,
        title: item.title,
        status: readItemState(record.itemStatus, item, idx) || "not_picked",
        verifiedCases: Number(readItemState(record.itemScannedCount, item, idx)) || 0,
        requiredCases: Number(item.quantity) || 0,
      }))
      .filter((item) => workflow === "essentials"
        ? !(Number.isSafeInteger(item.verifiedCases) && item.verifiedCases===item.requiredCases && item.status==='picked') &&
          !validBackorder(record,sourceOrder.orderId,order.lineItems[item.idx],item.verifiedCases)
        : item.status === "not_picked");

    if (outstanding.length > 0) {
      return res.status(400).json({
        error: workflow === "essentials"
          ? `${outstanding.length} Essentials item(s) still have unverified cases. Scan the cases present or explicitly leave the remaining cases on backorder.`
          : `${outstanding.length} item(s) still need to be marked before finishing.`,
        outstanding,
      });
    }

    // Food picking closes and labels its last route crate. Essentials are
    // already individual cases and were labeled one-by-one as they scanned.
    const finalCrateNumber = workflow === "essentials" ? null : record.currentCrateNumber;
    const finalCrateHasItems = workflow === "essentials" ? false : crateHasAnyItems(record, finalCrateNumber);
    if (workflow !== "essentials" && finalCrateHasItems && !record.closedCrates.includes(finalCrateNumber)) {
      record.closedCrates.push(finalCrateNumber);
    }

    record.completedAt ||= new Date().toISOString();
    record.completedBy ||= record.pickedBy;

    const foodOrder = orderForPickingWorkflow(sourceOrder, "orders");
    const essentialsOrder = orderForPickingWorkflow(sourceOrder, "essentials");
    const foodRecord = workflow === "orders"
      ? record
      : getWorkflowPickingRecord(state, key, foodOrder, "orders");
    const essentialsRecord = workflow === "essentials"
      ? record
      : getWorkflowPickingRecord(state, key, essentialsOrder, "essentials");
    const completion = workflowCompletion(
      sourceOrder,
      foodRecord,
      essentialsRecord,
      ESSENTIALS_SEPARATION_ENABLED
    );
    const { foodComplete, essentialsComplete, allComplete: allWorkflowsComplete } = completion;
    // Queue the exact confirmed shipment before publishing a completed pick.
    // Invalid or ambiguous quantities must never fall through to the old writer.
    let pilotJobKey;
    if (foodPilot && allWorkflowsComplete) {
      try {
        const foodLines = confirmedFoodLines(foodOrder,foodRecord,readItemState);
        const caseLines = confirmedCaseLines(sourceOrder,{lineItems:essentialsOrder.lineItems,record:essentialsRecord},readItemState);
        pilotJobKey = completionFulfillment.enqueue({store,source:sourceOrder,caseLines,foodLines,foodIdentityRecord:foodRecord,confirmedBy:record.completedBy});
      } catch(error) {
        return res.status(409).json({error:error.message});
      }
    }
    saveState(state);

    if (allWorkflowsComplete) {
      archiveCompletedOrder(key, foodOrder.lineItems.length > 0 ? foodRecord : essentialsRecord, sourceOrder, essentialsRecord);
    }

    // Auto-fulfill the real Shopify order(s) behind this stop now that
    // picking is done. Never lets a Shopify-side failure block the
    // finish itself — the physical pick is already done regardless —
    // any failure is logged (Railway logs) and returned in the
    // response so it can be handled by hand if it ever comes up.
    let fulfillmentResults = [];
    let shipment = null;
    if (allWorkflowsComplete) {
      try {
        if(store && !sourceOrder.isB2B) {
          const caseLines=ESSENTIALS_SEPARATION_ENABLED ? confirmedCaseLines(sourceOrder,{lineItems:essentialsOrder.lineItems,record:essentialsRecord},readItemState) : [];
          const jobKey=pilotJobKey || completionFulfillment.enqueue({store,source:sourceOrder,caseLines,confirmedBy:record.completedBy});
          shipment=await completionFulfillment.run(jobKey);
          fulfillmentResults=shipment.orders;
        } else if (sourceOrder.isB2B && !fullPickConfirmed(sourceOrder,foodRecord,essentialsRecord,
            ESSENTIALS_SEPARATION_ENABLED,readItemState)) {
          fulfillmentResults = [{ok:false,error:'Out-of-state items are missing or partial. Exact Shopify fulfillment needs logistics review; no fulfillment was sent.'}];
        } else {
          fulfillmentResults = await autoFulfillPickedOrders(sourceOrder);
        }
      } catch (err) {
        console.error(`[auto-fulfill] unexpected failure for stop ${key}:`, err.message);
        fulfillmentResults = [{ ok: false, error: err.message }];
      }
    }

    // Shopify removes fulfilled orders from its picking feed. Keep the
    // archived snapshot visible on the route board until delivery instead.
    const shopifyFulfilled = (!store || shipment?.status==='fulfilled') && allWorkflowsComplete &&
      fulfillmentResults.length > 0 && fulfillmentResults.every((result) => result.ok);
    if (shopifyFulfilled) {
      markArchivedOrderFulfilled(key, sourceOrder.orderId);
      if (ordersCache.byStopName[key]?.orderId === sourceOrder.orderId) {
        ordersCache.byStopName[key] = mergeRecentCompletedOrders(
          {}, loadArchive(), VALID_STOP_NAMES
        )[key];
      }
    }

    res.json({
      ok: true,
      completedAt: record.completedAt,
      completedBy: record.completedBy,
      finalCrateNumber: finalCrateHasItems ? finalCrateNumber : null,
      closedCrates: workflow === "essentials" ? [] : record.closedCrates,
      fulfillment: fulfillmentResults,
      shipment,
      completion: completionView(loadState(),key,sourceOrder),
      removedFromBoard: false,
      workflow,
      waitingForWorkflow: completion.waitingForWorkflow,
      retainedForDelivery: shopifyFulfilled,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Undoes a Finish — clears the completed lock so the order can be edited
// again (e.g. a mistake was noticed after finishing).
app.post("/api/picking-reopen", async (req, res) => {
  try {
    const { stopName } = req.body;
    if (!stopName) return res.status(400).json({ error: "stopName required" });
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(stopName);
    const sourceOrder = cache.byStopName[key];
    if (!sourceOrder) return res.status(404).json({ error: "No order found for this stop." });
    if (sourceOrder.retainedAfterFulfillment) {
      return res.status(409).json({ error: "This order is already fulfilled in Shopify and is locked for delivery and receiving." });
    }

    const state = loadState();
    const workflow = normalizedPickingWorkflow(req.body.workflow);
    if (workflow === "essentials") {
      const order = orderForPickingWorkflow(sourceOrder, workflow);
      const record = getEssentialsPickingRecord(state, key, order);
      record.completedAt = null;
      record.completedBy = null;
      saveState(state);
      return res.json({ ok: true, workflow });
    }
    const order = orderForPickingWorkflow(sourceOrder, workflow);
    const liveRecord = state.picking[key];
    // Trust any completed live record regardless of orderId drift — same
    // reasoning as /api/picked-summary above: completion locks the
    // record's items in place, and the merged orderId string can keep
    // moving underneath it without that meaning this data is stale.
    const alreadyHasRealData = Boolean(liveRecord && liveRecord.completedAt);

    if (!alreadyHasRealData) {
      // Today's live record doesn't actually have this order's real
      // completed work — most likely the day changed since it was
      // finished, and the daily reset already wiped it. Without this
      // check, "reopening" here would silently create a brand new
      // blank record instead of recovering what was really picked,
      // which is exactly what happened before this fix.
      const archive = loadArchive();
      const archived = archive[key];
      if (archived && archived.orderId === order.orderId) {
        state.picking[key] = { ...archived, completedAt: null, completedBy: null };
        saveState(state);
        return res.json({ ok: true, restoredFromArchive: true });
      }
      // No archive match either — genuinely nothing to reopen, so seed
      // a fresh record rather than pretending old data exists.
    }

    const record = getPickingRecord(state, key, order);
    record.completedAt = null;
    record.completedBy = null;
    saveState(state);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Wipes ONLY one stop's picking progress — status, scan counts, crate
// breakdown, who's picking, everything — back to a completely fresh
// record. Scoped deliberately: "Reset Today's Board" (/api/reset-day)
// wipes the ENTIRE day for every stop and every van/driver assignment,
// which is a bad tool for recovering one order that got corrupted mid-
// scan (a real incident — a bad wifi connection reordered scan
// responses on screen, forcing a full-board reset just to fix one
// stop). This exists so that never has to happen again.
app.post("/api/picking-reset-order", async (req, res) => {
  try {
    const { stopName } = req.body;
    if (!stopName) return res.status(400).json({ error: "stopName required" });
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(stopName);
    const order = cache.byStopName[key];
    if (!order) return res.status(404).json({ error: "No order found for this stop." });
    if (order.retainedAfterFulfillment) {
      return res.status(409).json({ error: "This order is already fulfilled in Shopify and is locked for delivery and receiving." });
    }

    const state = loadState();
    const workflow = normalizedPickingWorkflow(req.body.workflow);
    if (workflow === "essentials") {
      if (!state.essentialsPicking) state.essentialsPicking = {};
      delete state.essentialsPicking[key];
    } else {
      delete state.picking[key];
    }
    saveState(state);
    res.json({ ok: true, workflow });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Generates a PDF containing ONLY the items marked missing — meant to be
// printed and sent along with the driver, or handed to the store, so their
// team knows exactly what didn't make it onto the truck.
// Generates a small 4x6" label for one specific crate — route number,
// store name (big, this is what stops a driver from dropping the wrong
// crate at the wrong store), order number, crate number, and only the
// items actually packed into THAT crate.
// Shared by the Zebra-ready PDF label endpoint and the picking screen's
// label preview. One place decides what belongs to a physical crate.
async function getCrateLabelData(stopNameRaw, crateNumber, workflowRaw) {
  const cache = await fetchTodaysStopOrders();
  const key = pickingKeyFor(decodeURIComponent(stopNameRaw));
  const sourceOrder = cache.byStopName[key];
  if (!sourceOrder) return null;

  const state = loadState();
  const workflow = normalizedPickingWorkflow(workflowRaw);
  const order = orderForPickingWorkflow(sourceOrder, workflow);
  const record = getWorkflowPickingRecord(state, key, order, workflow);

  // Split-aware: a large-quantity item can legitimately have some
  // units in an earlier crate and the rest in this one, if "New
  // Crate" was tapped mid-scan. crateQtyForItem pulls the REAL count
  // that's physically in THIS specific crate — never the item's full
  // quantity just because it happens to still be active here, and
  // never zero just because most of it ended up somewhere else.
  const crateItems = order.lineItems
    .map((item, idx) => {
      const qty = crateQtyForItem(record, idx, item, crateNumber);
      if (qty <= 0) return null;
      return { title: item.title, quantity: qty };
    })
    .filter((item) => item !== null);

  if (crateItems.length === 0) return { empty: true };

  const { routeName } = routeInfoForStop(stopNameRaw);
  const stopNameUpper = decodeURIComponent(stopNameRaw).toUpperCase();
  const identity = storeIdentityFor(decodeURIComponent(stopNameRaw));

  return {
    empty: false,
    orderName: order.orderName,
    pickedBy: record.pickedBy || null,
    routeName: routeName || null,
    stopNameUpper,
    identity,
    crateItems,
    workflow,
  };
}

app.get("/api/crate-label-data/:stopName/:crateNumber", async (req, res) => {
  try {
    const crateNumber = parseInt(req.params.crateNumber, 10);
    const data = await getCrateLabelData(req.params.stopName, crateNumber, req.query.workflow);
    if (!data) return res.status(404).json({ error: "No order found for this stop." });
    if (data.empty) return res.status(404).json({ error: "No items found in this crate." });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: "Error building crate label data: " + err.message });
  }
});

app.get("/api/crate-label/:stopName/:crateNumber", async (req, res) => {
  try {
    const crateNumber = parseInt(req.params.crateNumber, 10);
    const data = await getCrateLabelData(req.params.stopName, crateNumber, req.query.workflow);
    if (!data) return res.status(404).send("No order found for this stop.");
    if (data.empty) return res.status(404).send("No items found in this crate.");

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${data.orderName}-crate${crateNumber}-label.pdf"`
    );
    renderCrateLabelPdf(res, data, crateNumber);
  } catch (err) {
    res.status(500).send("Error generating crate label: " + err.message);
  }
});

app.get("/api/crate-label-test.pdf", (req, res) => {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", 'inline; filename="zebra-4x3-test-label.pdf"');
  renderCrateLabelPdf(res, {
    routeName: "HF LOGISTICS · ZEBRA ZD421",
    stopNameUpper: "TEST STORE",
    orderName: "4X3-CALIBRATION",
    pickedBy: "Warehouse",
    crateItems: [
      { quantity: 12, title: "Chicken Bowl" },
      { quantity: 8, title: "Steak Bowl" },
      { quantity: 6, title: "Falafel Bowl" },
      { quantity: 4, title: "Hummus Cups" },
    ],
  }, 1, { testLabel: true });
});

app.get("/api/missing-items-pdf/:stopName", async (req, res) => {
  try {
    const cache = await fetchTodaysStopOrders();
    const key = pickingKeyFor(decodeURIComponent(req.params.stopName));
    const order = cache.byStopName[key];
    if (!order) return res.status(404).send("No order found for this stop.");

    const state = loadState();
    const record = getPickingRecord(state, key, order);

    const missingItems = order.lineItems
      .map((item, idx) => {
        const status = readItemState(record.itemStatus, item, idx);
        if (status === "missing") {
          return { ...item, idx, note: readItemState(record.itemNotes, item, idx) || "", quantity: item.quantity };
        }
        if (status === "partial") {
          const pickedQty = readItemState(record.itemPickedQty, item, idx) || 0;
          const shortQty = item.quantity - pickedQty;
          return {
            ...item,
            idx,
            note: readItemState(record.itemNotes, item, idx) || "",
            quantity: shortQty,
            isPartial: true,
            originalQty: item.quantity,
            pickedQty,
          };
        }
        return null;
      })
      .filter((item) => item !== null);

    if (missingItems.length === 0) {
      return res.status(404).send("No items are currently marked missing for this order.");
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${order.orderName}-missing-items.pdf"`
    );

    const doc = new PDFDocument({ margin: 50 });
    doc.pipe(res);

    function drawMissingHeaders() {
      const headerY = doc.y;
      doc.font("Helvetica-Bold").fontSize(9).fillColor("#8A8580");
      doc.text("QTY", 50, headerY, { width: 40, lineBreak: false });
      doc.text("ITEM", 95, headerY, { width: 280, lineBreak: false });
      doc.text("REASON", 380, headerY, { lineBreak: false });
      doc.y = headerY + 16;
      doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor("#222222").lineWidth(1).stroke();
      doc.y += 10;
    }

    const pageUsableWidthMissing = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const stopNameUpperMissing = req.params.stopName.toUpperCase();

    doc.font("Helvetica-Bold").fontSize(18).fillColor("#555555").text("HUMMUS FIT", { align: "left" });
    doc.moveDown(0.1);
    const stopFontSizeMissing = fitTextFontSize(doc, stopNameUpperMissing, pageUsableWidthMissing, 60, 32);
    doc.font("Helvetica-Bold").fontSize(stopFontSizeMissing).fillColor("#111111").text(stopNameUpperMissing, { align: "left" });
    doc.font("Helvetica-Bold").fontSize(13).fillColor("#B23A2E").text("MISSING ITEMS REPORT", { align: "left" });
    doc.font("Helvetica");
    doc.moveDown(1);

    doc.fontSize(13).fillColor("#111111").text(`Order: ${order.orderName}`);
    doc.fontSize(10).fillColor("#666666").text(
      `Reported: ${new Date().toLocaleString("en-US", { timeZone: "America/New_York" })}`
    );
    doc.moveDown(1);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor("#dddddd").stroke();
    doc.moveDown(0.7);
    drawMissingHeaders();

    const pageBottom = doc.page.height - doc.page.margins.bottom;

    missingItems.forEach((item, i) => {
      const displayTitle = item.isPartial
        ? `${item.title} — SHORT (picked ${item.pickedQty} of ${item.originalQty})`
        : item.title;
      const textHeight = doc.heightOfString(displayTitle, { width: 280, fontSize: 11 });
      const estimatedRowHeight = Math.max(20, textHeight + 8);

      if (doc.y + estimatedRowHeight > pageBottom) {
        doc.addPage();
        doc.y = 50;
        drawMissingHeaders();
      }

      const rowY = doc.y;
      if (i % 2 === 1) {
        doc.rect(46, rowY - 3, 503, estimatedRowHeight).fill("#FBEAE8");
      }
      doc.fontSize(11).fillColor("#111111");
      doc.text(String(item.quantity), 50, rowY + 1, { width: 40 });
      doc.text(displayTitle, 95, rowY + 1, { width: 280 });
      doc.fontSize(10).fillColor("#666666").text(item.note || "—", 380, rowY + 1, { width: 160 });
      const afterY = Math.max(doc.y, rowY + 20);
      doc.y = afterY + 6;
    });

    if (doc.y + 40 > pageBottom) {
      doc.addPage();
      doc.y = 50;
    }

    doc.moveDown(0.8);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor("#dddddd").stroke();
    doc.moveDown(0.5);
    doc.fontSize(10).fillColor("#666666").text(`${missingItems.length} item(s) missing from this order.`);

    doc.end();
  } catch (err) {
    res.status(500).send("Error generating missing items report: " + err.message);
  }
});

// ================= BOUNCIE — LIVE VAN STATUS =================
const BOUNCIE_CLIENT_ID = process.env.BOUNCIE_CLIENT_ID;
const BOUNCIE_CLIENT_SECRET = process.env.BOUNCIE_CLIENT_SECRET;
const BOUNCIE_AUTH_CODE = process.env.BOUNCIE_AUTH_CODE;
const BOUNCIE_REDIRECT_URI = process.env.BOUNCIE_REDIRECT_URI || "https://www.bouncie.dev";

let bouncieToken = null;
let bouncieTokenExpiresAt = 0;

async function getBouncieToken() {
  const now = Date.now();
  if (bouncieToken && now < bouncieTokenExpiresAt - 30000) return bouncieToken;
  if (!BOUNCIE_CLIENT_ID || !BOUNCIE_CLIENT_SECRET || !BOUNCIE_AUTH_CODE) {
    throw new Error("Bouncie not configured");
  }
  const body = new URLSearchParams({
    client_id: BOUNCIE_CLIENT_ID,
    client_secret: BOUNCIE_CLIENT_SECRET,
    grant_type: "authorization_code",
    code: BOUNCIE_AUTH_CODE,
    redirect_uri: BOUNCIE_REDIRECT_URI,
  });
  const res = await fetch("https://auth.bouncie.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: BOUNCIE_CLIENT_ID,
      client_secret: BOUNCIE_CLIENT_SECRET,
      grant_type: "authorization_code",
      code: BOUNCIE_AUTH_CODE,
      redirect_uri: BOUNCIE_REDIRECT_URI,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error("Bouncie token error: " + JSON.stringify(data));
  bouncieToken = data.access_token;
  bouncieTokenExpiresAt = now + (data.expires_in || 3300) * 1000;
  return bouncieToken;
}

let vanStatusCache = { fetchedAt: 0, vehicles: [] };
const VAN_STATUS_CACHE_MS = 20 * 1000;

app.get("/api/van-status", async (req, res) => {
  const now = Date.now();
  if (now - vanStatusCache.fetchedAt < VAN_STATUS_CACHE_MS) {
    return res.json({ vehicles: vanStatusCache.vehicles, configured: true });
  }
  try {
    const token = await getBouncieToken();
    const r = await fetch("https://api.bouncie.dev/v1/vehicles", {
      headers: { Authorization: token },
    });
    const vehicles = await r.json();
    if (!r.ok) throw new Error(JSON.stringify(vehicles));
    const simplified = vehicles.map((v) => {
      // A couple of vans (the 2016 Ford Transit, the 2022 RAM Promaster)
      // never got a nickName set in Bouncie. v.model is an object
      // ({make, name, year}), not a string — falling straight through to
      // it, as this used to, handed the dispatch board's frontend an
      // object where it expects a string and it crashed calling
      // .toLowerCase() on it, which took the whole route board down.
      let nickName = v.nickName;
      if (!nickName && v.model) {
        nickName = [v.model.year, v.model.make, v.model.name].filter(Boolean).join(" ");
      }
      return {
        imei: String(v.imei || VAN_TO_BOUNCIE_IMEI[canonicalVehicleName(nickName)] || ""),
        nickName: nickName || "",
        speed: (v.stats && v.stats.speed) || 0,
        isRunning: !!(v.stats && v.stats.isRunning),
        address: (v.stats && v.stats.location && v.stats.location.address) || "",
      };
    });
    vanStatusCache = { fetchedAt: now, vehicles: simplified };
    res.json({ vehicles: simplified, configured: true });
  } catch (err) {
    res.json({ vehicles: [], configured: false, error: err.message });
  }
});

// ================= GOOGLE MAPS — ROUTE OPTIMIZATION & LIVE ETA =================
const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY;
const LIVE_ETA_CACHE_MS = 60 * 1000;
let mapsHealth = { operational: null, checkedAt: null, error: null };
function recordMapsHealth(operational, error = null) {
  mapsHealth = { operational, checkedAt: new Date().toISOString(), error };
}
const liveEtaCache = new Map();
const liveEtaInFlight = new Map();
const liveEtaUnavailableUntil = new Map();
let etaVehiclesCache = { fetchedAt: 0, vehicles: [] };
let etaVehiclesInFlight = null;
let etaVehiclesAttemptedAt = 0;
const trackingTripsCache = new Map();
const trackingTripsInFlight = new Map();
const trackingTripsFailureUntil = new Map();
const destinationCoordinatesCache = new Map();
const destinationCoordinatesFailureUntil = new Map();
const TRACKING_TRIPS_CACHE_MS = 2 * 60 * 1000;

async function getTrackingTrips(imei) {
  const cached = trackingTripsCache.get(imei);
  if (cached && Date.now() - cached.fetchedAt < TRACKING_TRIPS_CACHE_MS) return cached.trips;
  if (Date.now() < (trackingTripsFailureUntil.get(imei) || 0)) throw new Error("Trip history is temporarily unavailable");
  if (trackingTripsInFlight.has(imei)) return trackingTripsInFlight.get(imei);
  const pending = (async () => {
    const token = await getBouncieToken();
    const params = new URLSearchParams({ imei: String(imei), "gps-format": "geojson" });
    const response = await fetch(`https://api.bouncie.dev/v1/trips?${params}`, {
      headers: { Authorization: token }, signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`Bouncie trip lookup failed (${response.status})`);
    const trips = await response.json();
    if (!Array.isArray(trips)) throw new Error("Bouncie trip lookup returned invalid data");
    const recent = trips.filter((trip) => Date.parse(trip.endTime) >= Date.now() - 48 * 60 * 60 * 1000);
    trackingTripsCache.set(imei, { fetchedAt: Date.now(), trips: recent });
    trackingTripsFailureUntil.delete(imei);
    return recent;
  })().catch((error) => {
    trackingTripsFailureUntil.set(imei, Date.now() + 60 * 1000);
    throw error;
  }).finally(() => trackingTripsInFlight.delete(imei));
  trackingTripsInFlight.set(imei, pending);
  return pending;
}

async function getStopCoordinates(stop) {
  const key = stop.address;
  const known = knownDestination(key);
  if (known) return known;
  if (destinationCoordinatesCache.has(key)) return destinationCoordinatesCache.get(key);
  if (Date.now() < (destinationCoordinatesFailureUntil.get(key) || 0)) {
    throw new Error("Store destination is temporarily unavailable");
  }
  // The Census geocoder is independent of Google Directions. A Maps billing
  // failure must not hide tracking for a route that the driver has started.
  const pending = (async () => {
    const params = new URLSearchParams({ address: stop.address, benchmark: "Public_AR_Current", format: "json" });
    const response = await fetch(`https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?${params}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`Store destination lookup failed (${response.status})`);
    const destination = censusDestination(await response.json(), stop.address);
    if (!destination) throw new Error("Store destination has no unambiguous address match");
    return destination;
  })().catch((error) => {
    destinationCoordinatesCache.delete(key);
    destinationCoordinatesFailureUntil.set(key, Date.now() + 60 * 1000);
    throw error;
  });
  destinationCoordinatesCache.set(key, pending);
  return pending;
}

async function tripVisitsForRoute(route, meta, imei, trips = null) {
  const history = trips || await getTrackingTrips(imei);
  const stopById = new Map(route.stops.map((stop) => [stop.id, stop]));
  const ids = meta?.optimizedStopIds || route.stops.map((stop) => stop.id);
  const coordinates = await Promise.allSettled(ids.map((id) => getStopCoordinates(stopById.get(id))));
  const endedNear = {};
  const passedNear = {};
  ids.forEach((id, index) => {
    const result = coordinates[index];
    if (result.status !== "fulfilled") return;
    const endedAt = firstTripEndNearStore(history, result.value, meta.startedAt);
    const passedAt = firstCompletedTripPassingStore(history, result.value, meta.startedAt);
    if (Number.isFinite(endedAt)) endedNear[id] = endedAt;
    if (Number.isFinite(passedAt)) passedNear[id] = passedAt;
  });
  return { endedNear, passedNear };
}

async function applyStoreTrackingPrivacy(state, route, stop, eta) {
  if (!eta.started || !eta.vanImei) return;
  const startedAt = state.routeMeta[route.id]?.startedAt;
  const status = state.stopStatus[stop.id] || {};
  let cutoff = trackingCutoffAt(startedAt, status);
  if (!Number.isFinite(cutoff)) {
    eta.trackingAvailable = false;
    return;
  }
  // Driver arrival and delivery taps take precedence. A Bouncie trip ending
  // at the store also closes tracking when the driver forgets to tap.
  if (Date.now() < cutoff && status.status !== "delivered" && !status.arrivedAt) {
    const [trips, destination] = await Promise.all([
      getTrackingTrips(eta.vanImei), getStopCoordinates(stop),
    ]);
    const tripEndAt = firstTripEndNearStore(trips, destination, startedAt);
    cutoff = trackingCutoffAt(startedAt, status, tripEndAt);
    const passedAt = firstCompletedTripPassingStore(trips, destination, startedAt);
    if (Number.isFinite(passedAt)) cutoff = Math.min(cutoff, passedAt);
    // Planned stop order is not proof of the driver's actual visit order.
    // Keep tracking open for an unvisited store even if a later listed store
    // was reached first.
    if ((Number.isFinite(tripEndAt) || Number.isFinite(passedAt)) && Date.now() >= cutoff) {
      eta.vanPassedLocation = true;
    }
  }
  eta.trackingEndsAt = new Date(cutoff).toISOString();
  eta.trackingAvailable = Date.now() < cutoff;
}

async function getEtaVehicles() {
  if (Date.now() - etaVehiclesCache.fetchedAt < VAN_STATUS_CACHE_MS) return etaVehiclesCache.vehicles;
  if (!etaVehiclesInFlight) {
    etaVehiclesInFlight = (async () => {
      etaVehiclesAttemptedAt = Date.now();
      const token = await getBouncieToken();
      const response = await fetch("https://api.bouncie.dev/v1/vehicles", {
        headers: { Authorization: token }, signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) throw new Error(`Bouncie vehicle lookup failed (${response.status})`);
      const vehicles = await response.json();
      etaVehiclesCache = { fetchedAt: Date.now(), vehicles };
      return vehicles;
    })().finally(() => { etaVehiclesInFlight = null; });
  }
  return etaVehiclesInFlight;
}

async function liveEtasForRoute(route, state, vanImei) {
  const meta = state.routeMeta[route.id];
  const visits = await tripVisitsForRoute(route, meta, vanImei);
  const effectiveStopStatus = progressFromTripEnds(meta.optimizedStopIds,
    state.stopStatus, visits.endedNear).effectiveStatus;
  for (const id of Object.keys(visits.passedNear)) {
    effectiveStopStatus[id] = { ...effectiveStopStatus[id], status: "delivered" };
  }
  const firstStopId = meta.optimizedStopIds.find((id) => effectiveStopStatus[id]?.status !== "delivered");
  const firstStop = route.stops.find((stop) => stop.id === firstStopId);
  if (!firstStop || !vanImei || !GOOGLE_MAPS_API_KEY) return null;
  const key = `${route.id}:${meta.startedAt}:${vanImei}:${firstStopId}`;
  if (Date.now() < (liveEtaUnavailableUntil.get(key) || 0)) return null;
  const cached = liveEtaCache.get(key);
  if (cached && Date.now() - cached.updatedAt < LIVE_ETA_CACHE_MS) {
    return {
      ...cached,
      byStopId: remainingStopEtas(meta, route, effectiveStopStatus, cached.firstLegSeconds,
        UNLOAD_MINUTES_PER_STOP * 60, cached.updatedAt),
    };
  }
  if (liveEtaInFlight.has(key)) return liveEtaInFlight.get(key);
  const pending = (async () => {
    const vehicles = await getEtaVehicles();
    const vehicle = vehicles.find((entry) => String(entry.imei) === String(vanImei));
    const positionAt = Date.parse(vehicle?.stats?.lastUpdated);
    // A parked/offline Bouncie device can retain yesterday's coordinates.
    // Never call that a live arrival estimate.
    if (!Number.isFinite(positionAt) || Date.now() - positionAt > 10 * 60 * 1000 ||
        positionAt > Date.now() + 60 * 1000) return null;
    const location = vehicle?.stats?.location;
    const lat = Number(location?.lat);
    const lon = Number(location?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) ||
        Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return null;
    const origin = `${lat},${lon}`;
    const params = new URLSearchParams({
      origin, destination: firstStop.address, mode: "driving",
      departure_time: "now", traffic_model: "best_guess", key: GOOGLE_MAPS_API_KEY,
    });
    const response = await fetch(`https://maps.googleapis.com/maps/api/directions/json?${params}`, {
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) {
      recordMapsHealth(false, `Google Directions HTTP ${response.status}`);
      throw new Error(`Google Directions lookup failed (${response.status})`);
    }
    const directions = await response.json();
    if (directions.status !== "OK") {
      recordMapsHealth(false, `Google Directions: ${directions.status}`);
      throw new Error(`Google Directions status ${directions.status}`);
    }
    recordMapsHealth(true);
    const leg = directions.routes?.[0]?.legs?.[0];
    const firstLegSeconds = Number(leg?.duration_in_traffic?.value);
    if (!Number.isFinite(firstLegSeconds)) {
      recordMapsHealth(false, "Google live traffic duration is unavailable");
      return null;
    }
    const updatedAt = Date.now();
    const value = { firstLegSeconds, updatedAt };
    for (const [cacheKey, entry] of liveEtaCache) {
      if (updatedAt - entry.updatedAt > 5 * LIVE_ETA_CACHE_MS) liveEtaCache.delete(cacheKey);
    }
    liveEtaCache.set(key, value);
    liveEtaUnavailableUntil.delete(key);
    return {
      ...value,
      byStopId: remainingStopEtas(meta, route, effectiveStopStatus, firstLegSeconds,
        UNLOAD_MINUTES_PER_STOP * 60, updatedAt),
    };
  })().catch((error) => {
    // Avoid repeating a slow/failed external lookup on every 15-second
    // receiving poll. The initial estimate remains available meanwhile.
    liveEtaUnavailableUntil.set(key, Date.now() + LIVE_ETA_CACHE_MS);
    console.warn(`[store-eta] ${route.id}: ${error.message}`);
    return null;
  }).finally(() => { liveEtaInFlight.delete(key); });
  liveEtaInFlight.set(key, pending);
  return pending;
}

function getRouteById(routeId) {
  return ROUTES.find((r) => r.id === routeId) || B2B_ROUTES.find((r) => r.id === routeId);
}

// Same lookup a store employee's QR-code page needs: given the stop name
// on their picklist, find which route/van they're on and their real
// position in it (used below to compute a live ETA once that route has
// actually been started for the day).
function findRouteAndStopByName(stopName, state) {
  const target = String(stopName || "").trim().toLowerCase();
  const matches = [];
  for (const route of [...ROUTES, ...B2B_ROUTES]) {
    const stop = route.stops.find((s) => s.name.toLowerCase() === target);
    if (stop) matches.push({ route, stop });
  }
  if (!matches.length) return null;
  const todayDow = getEasternWeekday(new Date());
  const score = ({ route, stop }) => {
    const meta = state && state.routeMeta && state.routeMeta[route.id];
    const assignment = state && state.assignments && state.assignments[route.id];
    const stopStatus = state && state.stopStatus && state.stopStatus[stop.id];
    return (meta && meta.startedAt ? 2000 : 0)
      + (route.day === todayDow ? 1000 : 0)
      + (assignment && assignment.van ? 100 : 0)
      + (stopStatus && stopStatus.status && stopStatus.status !== "not_started" ? 25 : 0);
  };
  matches.sort((a, b) => {
    const scoreDifference = score(b) - score(a);
    if (scoreDifference) return scoreDifference;
    const aStarted = state && state.routeMeta && state.routeMeta[a.route.id] && state.routeMeta[a.route.id].startedAt || "";
    const bStarted = state && state.routeMeta && state.routeMeta[b.route.id] && state.routeMeta[b.route.id].startedAt || "";
    return String(bStarted).localeCompare(String(aStarted));
  });
  return matches[0];
}

// Live ETA for one store's delivery, shown on their picklist page (the
// same page the QR code lands them on). Mirrors the math in
// /api/route-eta/:routeId, just resolved down to a single stop by name
// instead of the whole route. Returns null if this stop name doesn't
// match a real route stop at all; returns started:false (with just the
// scheduled time slot) if the route hasn't been started yet today, since
// there's nothing live to show until a driver actually leaves HQ.
function computeEtaForStop(state, stopName) {
  const found = findRouteAndStopByName(stopName, state);
  if (!found) return null;
  const { route, stop } = found;

  // Ground truth beats the math: if the driver has already marked this
  // stop delivered on the dispatch board, say so directly instead of
  // falling through to an eta calc that would otherwise go blank/pending
  // once the stop is behind the van in the optimized order (see the loop
  // below — a passed stop simply stops matching, which used to render as
  // nothing at all on the store-facing page).
  // Whichever van is currently assigned to this route — already persisted
  // by /api/assign and correctly scoped to the active delivery window (see
  // loadState's reset logic above), so this is real ground truth, not a
  // guess. Store employees use this to open the live van map for the exact
  // van heading to them, not just a generic fleet view.
  const van = (state.assignments[route.id] && state.assignments[route.id].van) || null;
  const vanImei = van ? VAN_TO_BOUNCIE_IMEI[van] || null : null;
  const meta = state.routeMeta[route.id];
  const started = routeHasStarted(meta);

  const stopStatus = state.stopStatus[stop.id];
  const arrivedAt = stopStatus && (stopStatus.arrivedAt || stopStatus.deliveredAt) || null;
  const trackingEndsAt = arrivedAt
    ? new Date(new Date(arrivedAt).getTime() + STORE_TRACKING_GRACE_MS).toISOString()
    : null;
  const trackingAvailable = Boolean(
    started && vanImei && (!trackingEndsAt || Date.now() < new Date(trackingEndsAt).getTime())
  );
  if (stopStatus && stopStatus.status === "delivered") {
    return {
      routeId: route.id,
      routeName: route.name,
      scheduledTime: route.time || null,
      started: true,
      delivered: true,
      deliveredAt: stopStatus.deliveredAt || null,
      eta: null,
      stopsAway: null,
      van,
      vanImei,
      trackingAvailable,
      trackingEndsAt,
      fleetTrackerUrl: FLEET_TRACKER_URL,
    };
  }

  if (!routeHasEtaPlan(meta)) {
    return {
      routeId: route.id,
      routeName: route.name,
      scheduledTime: route.time || null,
      started,
      delivered: false,
      eta: null,
      stopsAway: null,
      van,
      vanImei,
      trackingAvailable,
      trackingEndsAt,
      fleetTrackerUrl: FLEET_TRACKER_URL,
    };
  }
  const startedAt = new Date(meta.startedAt).getTime();
  const UNLOAD_MS = UNLOAD_MINUTES_PER_STOP * 60 * 1000;
  let cumulativeMs = 0;
  for (let i = 0; i < meta.optimizedStopIds.length; i++) {
    // Same math as /api/route-eta/:routeId — drive time for this leg,
    // plus every prior stop already used up its own unload buffer before
    // the van could pull away again. Leaving the unload buffer out here
    // would show every stop after the first as arriving earlier than the
    // van actually can.
    cumulativeMs += (meta.legDurationsSeconds[i] || 0) * 1000;
    if (meta.optimizedStopIds[i] === stop.id) {
      return {
        routeId: route.id,
        routeName: route.name,
        scheduledTime: route.time || null,
        started: true,
        delivered: false,
        eta: new Date(startedAt + cumulativeMs).toISOString(),
        stopsAway: i,
        totalStopsOnRoute: meta.optimizedStopIds.length,
        van,
        vanImei,
        trackingAvailable,
        trackingEndsAt,
        fleetTrackerUrl: FLEET_TRACKER_URL,
      };
    }
    cumulativeMs += UNLOAD_MS;
  }
  // Route was started, but this stop isn't in the optimized order (e.g.
  // it was added after "Create Route" already ran today) — no ETA yet.
  return {
    routeId: route.id,
    routeName: route.name,
    scheduledTime: route.time || null,
    started: true,
    delivered: false,
    eta: null,
    stopsAway: null,
    van,
    vanImei,
    trackingAvailable,
    trackingEndsAt,
    fleetTrackerUrl: FLEET_TRACKER_URL,
  };
}

// Commercial vans can't legally use NY-area parkways (low bridge clearances,
// posted no-commercial-vehicle restrictions). Google's Directions API has no
// "avoid this specific road" option, so instead we check every route it
// generates against the real list of restricted parkways and flag it
// clearly if any leg would send a driver onto one.
const RESTRICTED_PARKWAYS = [
  // NYC
  "Belt Parkway", "Belt Pkwy",
  "FDR Drive", "Franklin D. Roosevelt Drive",
  "Henry Hudson Parkway", "Henry Hudson Pkwy",
  "Cross Island Parkway", "Cross Island Pkwy",
  "Jackie Robinson Parkway", "Jackie Robinson Pkwy",
  "Bronx River Parkway", "Bronx River Pkwy",
  "Hutchinson River Parkway", "Hutchinson River Pkwy", "Hutch River Pkwy",
  "Mosholu Parkway", "Mosholu Pkwy",
  "Pelham Parkway", "Pelham Pkwy",
  "Ocean Parkway", "Ocean Pkwy",
  "Korean War Veterans Parkway", "Korean War Veterans Pkwy",
  "Grand Central Parkway", "Grand Central Pkwy",
  // Long Island
  "Bethpage State Parkway", "Bethpage Parkway", "Bethpage Pkwy",
  "Heckscher State Parkway", "Heckscher Parkway", "Heckscher Pkwy",
  "Loop Parkway", "Loop Pkwy",
  "Meadowbrook State Parkway", "Meadowbrook Parkway", "Meadowbrook Pkwy",
  "Northern State Parkway", "Northern State Pkwy", "Northern Parkway", "Northern Pkwy",
  "Robert Moses Causeway",
  "Sagtikos State Parkway", "Sagtikos Parkway", "Sagtikos Pkwy",
  "Sunken Meadow State Parkway", "Sunken Meadow Parkway", "Sunken Meadow Pkwy",
  "Southern State Parkway", "Southern State Pkwy", "Southern Parkway", "Southern Pkwy",
  "Wantagh State Parkway", "Wantagh Parkway", "Wantagh Pkwy",
  // Hudson Valley (unlikely for these routes, but included for completeness)
  "Cross County Parkway", "Cross County Pkwy",
  "Saw Mill River Parkway", "Saw Mill River Pkwy",
  "Taconic State Parkway", "Taconic Pkwy",
  "Sprain Brook Parkway", "Sprain Brook Pkwy",
  "Long Mountain Parkway", "Long Mountain Pkwy",
  "Bear Mountain Parkway", "Bear Mountain Pkwy",
  "Palisades Interstate Parkway", "Palisades Pkwy",
  "Lake Welch Parkway", "Lake Welch Pkwy",
];
const restrictedLower = RESTRICTED_PARKWAYS.map((p) => p.toLowerCase());

function stripHtml(text) {
  return text.replace(/<[^>]*>/g, "");
}

// Pulls out anything that looks like "___ Parkway" or "___ Pkwy" from a
// turn-by-turn instruction, regardless of whether it's on our known list —
// this catches parkways we might not have thought to list explicitly.
function extractParkwayMentions(instructionHtml) {
  const text = stripHtml(instructionHtml);
  const results = new Set();
  const connectorRegex =
    /\b(?:onto|on|toward|via)\s+([A-Z][\w.'-]*(?:\s[A-Za-z.'-]+){0,4}?\s(?:Parkway|Pkwy))\b/g;
  let m;
  while ((m = connectorRegex.exec(text)) !== null) {
    results.add(m[1].replace(/\s[NSEW]$/, "").trim());
  }
  if (results.size === 0) {
    const bareRegex = /\b([A-Z][\w.'-]*(?:\s[A-Za-z.'-]+){0,3}\s(?:Parkway|Pkwy))\b/g;
    while ((m = bareRegex.exec(text)) !== null) {
      results.add(m[1].replace(/\s[NSEW]$/, "").trim());
    }
  }
  return Array.from(results);
}

// Calls Google Directions API to find the fastest stop order for a route,
// starting and ending at HQ. Returns the optimized stop order plus the
// estimated drive time (seconds) for each leg of the trip.
async function planRouteWithGoogle(route, optimize) {
  if (!GOOGLE_MAPS_API_KEY) {
    throw new Error("GOOGLE_MAPS_API_KEY not configured");
  }
  const origin = encodeURIComponent(HQ.address);
  const destination = encodeURIComponent(HQ.address);
  const waypoints =
    (optimize ? "optimize:true|" : "") + route.stops.map((s) => encodeURIComponent(s.address)).join("|");

  const url =
    `https://maps.googleapis.com/maps/api/directions/json` +
    `?origin=${origin}&destination=${destination}&waypoints=${waypoints}` +
    `&mode=driving&key=${GOOGLE_MAPS_API_KEY}`;

  const res = await fetch(url);
  const data = await res.json();
  if (data.status !== "OK" || !data.routes || !data.routes[0]) {
    recordMapsHealth(false, `Google Directions: ${data.status || res.status}`);
    throw new Error(`Google Directions error: ${data.status} ${data.error_message || ""}`);
  }
  const googleRoute = data.routes[0];
  const waypointOrder = optimize ? googleRoute.waypoint_order : route.stops.map((_, index) => index);
  const legs = googleRoute.legs; // length = stops.length + 1 (HQ->stop1->stop2->...->HQ)

  const optimizedStops = waypointOrder.map((idx) => route.stops[idx]);
  const legDurations = legs.map((leg) => leg.duration.value); // seconds
  const legDistances = legs.map((leg) => leg.distance.text);

  // Scan every turn-by-turn step across every leg for parkway mentions.
  // Only flag ones that match the actual real restricted-parkway list —
  // plenty of ordinary roads have "Parkway" or "Pkwy" in their name
  // without being one of the legally-restricted ones (e.g. HQ's own
  // street, Motor Pkwy, is a normal local road, not a state parkway).
  const flaggedSet = new Set();
  legs.forEach((leg) => {
    (leg.steps || []).forEach((step) => {
      const mentions = extractParkwayMentions(step.html_instructions || "");
      mentions.forEach((mention) => {
        const isKnownRestricted = restrictedLower.includes(mention.toLowerCase());
        if (isKnownRestricted) {
          flaggedSet.add(mention);
        }
      });
    });
  });

  return {
    optimizedStopIds: optimizedStops.map((s) => s.id),
    legDurationsSeconds: legDurations,
    legDistances,
    totalDurationSeconds: legDurations.reduce((a, b) => a + b, 0),
    flaggedParkways: Array.from(flaggedSet),
    computedAt: new Date().toISOString(),
  };
}

async function optimizeRouteWithGoogle(route) {
  return planRouteWithGoogle(route, !route.fixedStopOrder);
}

async function planListedRouteWithGoogle(route) {
  return planRouteWithGoogle(route, false);
}

function listedOrExistingStopOrder(route, meta) {
  const ids = meta?.optimizedStopIds;
  if (!Array.isArray(ids) || ids.length !== route.stops.length) return route;
  const byId = new Map(route.stops.map((stop) => [stop.id, stop]));
  if (new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id))) return route;
  return { ...route, stops: ids.map((id) => byId.get(id)) };
}

function cachedRouteMatchesDefinition(meta, route) {
  if (!meta || !Array.isArray(meta.optimizedStopIds)) return false;
  if (meta.optimizedStopIds.length !== route.stops.length) return false;
  if (!Array.isArray(meta.legDurationsSeconds) ||
      meta.legDurationsSeconds.length < route.stops.length) return false;
  const currentStopIds = new Set(route.stops.map((stop) => stop.id));
  return meta.optimizedStopIds.every((stopId) => currentStopIds.has(stopId));
}

app.post("/api/optimize-route", async (req, res) => {
  const { routeId } = req.body;
  const route = getRouteById(routeId);
  if (!route) return res.status(404).json({ error: "Route not found" });

  try {
    const optimized = await optimizeRouteWithGoogle(route);
    const state = loadState();
    state.routeMeta[routeId] = {
      ...(state.routeMeta[routeId] || {}),
      ...optimized,
    };
    saveState(state);
    res.json({ ok: true, optimized, state });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/start-route", async (req, res) => {
  const { routeId } = req.body;
  const route = getRouteById(routeId);
  if (!route) return res.status(404).json({ error: "Route not found" });

  let state = loadState();
  if (state.routeMeta[routeId]?.startedAt) return res.json({ ok: true, state });
  const assignedVan = state.assignments[routeId] && state.assignments[routeId].van;
  if (!assignedVan || !VAN_TO_BOUNCIE_IMEI[assignedVan]) {
    return res.status(400).json({ error: "Select the actual Bouncie van before starting this route so stores can track their delivery." });
  }
  try {
    // Recompute when today's cached route was created from an older permanent definition.
    if (!cachedRouteMatchesDefinition(state.routeMeta[routeId], route)) {
      const optimized = await optimizeRouteWithGoogle(route);
      // The Maps request can overlap live picking or stop updates. Reload
      // before persisting so a route start never rolls those updates back.
      state = loadState();
      if (state.routeMeta[routeId]?.startedAt) return res.json({ ok: true, state });
      state.routeMeta[routeId] = { ...(state.routeMeta[routeId] || {}), ...optimized };
    }
    state.routeMeta[routeId].startedAt = new Date().toISOString();
    saveState(state);
    res.json({ ok: true, state });
  } catch (err) {
    // Even if Google Maps isn't configured/fails, still record the start time
    // so the board reflects reality — just without ETAs.
    state = loadState();
    if (state.routeMeta[routeId]?.startedAt) return res.json({ ok: true, state });
    state.routeMeta[routeId] = {
      ...(state.routeMeta[routeId] || {}),
      startedAt: new Date().toISOString(),
    };
    saveState(state);
    res.json({ ok: true, state, warning: err.message });
  }
});

const detectDeparture = createDepartureDetector();
const pendingDepartures = new Map();
let automaticRouteCheckInFlight = false;

async function checkAutomaticRouteStarts() {
  if (automaticRouteCheckInFlight) return;
  automaticRouteCheckInFlight = true;
  try {
    const now = Date.now();
    const vehicles = await getEtaVehicles();
    for (const vehicle of vehicles) {
      const departure = detectDeparture(vehicle, now);
      if (departure) pendingDepartures.set(departure.imei, departure);
    }
    for (const [imei, departure] of pendingDepartures) {
      if (now - Date.parse(departure.departedAt) > 10 * 60 * 1000) {
        pendingDepartures.delete(imei);
        continue;
      }
      if (todayEasternFor(new Date(departure.departedAt)) !== todayEastern()) {
        pendingDepartures.delete(imei);
        continue;
      }
      const state = loadState();
      const orders = (await fetchTodaysStopOrders()).byStopName;
      const easternHour = Number(new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York", hour: "numeric", hourCycle: "h23",
      }).format(new Date()));
      const route = routeForDeparture([...ROUTES, ...B2B_ROUTES], state, orders,
        imei, VAN_TO_BOUNCIE_IMEI, getEasternWeekday(), easternHour);
      if (!route) continue;

      let planned = null;
      let planError = null;
      if (!cachedRouteMatchesDefinition(state.routeMeta[route.id], route)) {
        try {
          // Follow the board's listed stop order unless dispatch already
          // created a route. Auto-start must never silently reorder stops.
          planned = await planListedRouteWithGoogle(listedOrExistingStopOrder(route, state.routeMeta[route.id]));
        } catch (error) { planError = error; }
      }
      const current = loadState();
      if (current.routeMeta[route.id]?.startedAt ||
          String(VAN_TO_BOUNCIE_IMEI[current.assignments[route.id]?.van]) !== imei) {
        pendingDepartures.delete(imei);
        continue;
      }
      current.routeMeta[route.id] = {
        ...(current.routeMeta[route.id] || {}), ...(planned || {}),
        startedAt: departure.departedAt, startSource: "assigned-van-departure",
      };
      saveState(current);
      pendingDepartures.delete(imei);
      console.log(`[auto-route-start] ${route.id} started from assigned van departure`);
      if (planError) console.warn(`[auto-route-start] ${route.id} ETA plan unavailable: ${planError.message}`);
    }
  } catch (error) {
    console.warn(`[auto-route-start] ${error.message}`);
  } finally {
    automaticRouteCheckInFlight = false;
  }
}

async function checkMapsHealth() {
  if (!GOOGLE_MAPS_API_KEY) {
    recordMapsHealth(false, "Google Maps key is not configured");
    return;
  }
  const easternHour = Number(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "numeric", hourCycle: "h23",
  }).format(new Date()));
  if (easternHour < 3 || easternHour > 13 ||
      (mapsHealth.checkedAt && Date.now() - Date.parse(mapsHealth.checkedAt) < 30 * 60 * 1000)) return;
  try {
    const params = new URLSearchParams({ origin: HQ.address, destination: ROUTES[0].stops[0].address,
      mode: "driving", departure_time: "now", traffic_model: "best_guess", key: GOOGLE_MAPS_API_KEY });
    const response = await fetch(`https://maps.googleapis.com/maps/api/directions/json?${params}`, {
      signal: AbortSignal.timeout(7000),
    });
    const result = await response.json();
    if (!response.ok || result.status !== "OK" ||
        !result.routes?.[0]?.legs?.[0]?.duration_in_traffic) {
      throw new Error(`Google Directions ${result.status || response.status}`);
    }
    recordMapsHealth(true);
  } catch (error) {
    recordMapsHealth(false, error.message);
    console.warn(`[maps-health] ${error.message}`);
  }
}

const etaPlanRetryAfter = new Map();
let etaPlanRepairInFlight = false;
async function repairMissingEtaPlans() {
  if (etaPlanRepairInFlight || !GOOGLE_MAPS_API_KEY) return;
  etaPlanRepairInFlight = true;
  try {
    const snapshot = loadState();
    const now = Date.now();
    for (const route of [...ROUTES, ...B2B_ROUTES]) {
      const meta = snapshot.routeMeta[route.id];
      const startedAt = Date.parse(meta?.startedAt);
      if (!Number.isFinite(startedAt) || startedAt > now ||
          now - startedAt > 16 * 60 * 60 * 1000 || routeHasEtaPlan(meta) ||
          (route.day !== undefined && route.day !== getEasternWeekday()) ||
          !VAN_TO_BOUNCIE_IMEI[snapshot.assignments[route.id]?.van] ||
          now < (etaPlanRetryAfter.get(route.id) || 0)) continue;
      try {
        // Repair only missing ETA data. Keep the route's existing start,
        // assignments, stops, orders, and picking records untouched.
        const planned = await planListedRouteWithGoogle(listedOrExistingStopOrder(route, meta));
        const current = loadState();
        if (current.routeMeta[route.id]?.startedAt !== meta.startedAt ||
            routeHasEtaPlan(current.routeMeta[route.id])) continue;
        current.routeMeta[route.id] = { ...current.routeMeta[route.id], ...planned };
        saveState(current);
        etaPlanRetryAfter.delete(route.id);
        console.log(`[eta-plan-repair] ${route.id} restored listed-order ETA plan`);
      } catch (error) {
        etaPlanRetryAfter.set(route.id, Date.now() + 5 * 60 * 1000);
        console.warn(`[eta-plan-repair] ${route.id}: ${error.message}`);
      }
    }
  } finally {
    etaPlanRepairInFlight = false;
  }
}

setInterval(checkAutomaticRouteStarts, 30 * 1000);
setTimeout(checkAutomaticRouteStarts, 5 * 1000);
setInterval(checkMapsHealth, 30 * 60 * 1000);
setTimeout(checkMapsHealth, 8 * 1000);
setInterval(repairMissingEtaPlans, 2 * 60 * 1000);
setTimeout(repairMissingEtaPlans, 12 * 1000);

app.get("/api/route-eta/:routeId", (req, res) => {
  const state = loadState();
  const meta = state.routeMeta[req.params.routeId];
  if (!meta || !meta.startedAt || !meta.legDurationsSeconds) {
    return res.json({ available: false });
  }
  const startedAt = new Date(meta.startedAt).getTime();
  const UNLOAD_MS = UNLOAD_MINUTES_PER_STOP * 60 * 1000;
  let cumulativeMs = 0;
  const etaByStopId = {};
  meta.optimizedStopIds.forEach((stopId, i) => {
    cumulativeMs += meta.legDurationsSeconds[i] * 1000;
    etaByStopId[stopId] = new Date(startedAt + cumulativeMs).toISOString();
    // After arriving, the driver needs time to unload before the next
    // leg of driving can realistically begin.
    cumulativeMs += UNLOAD_MS;
  });
  // final leg is the trip back to HQ (no unload time needed at HQ itself)
  cumulativeMs += meta.legDurationsSeconds[meta.legDurationsSeconds.length - 1] * 1000;
  const etaBackToHQ = new Date(startedAt + cumulativeMs).toISOString();

  res.json({
    available: true,
    optimizedStopIds: meta.optimizedStopIds,
    etaByStopId,
    etaBackToHQ,
    startedAt: meta.startedAt,
    unloadMinutesPerStop: UNLOAD_MINUTES_PER_STOP,
  });
});

// Public, cross-service ETA lookup by store name — this is what the
// hummusfit-receiving app's employee-facing page calls (via a browser
// fetch from a different Railway domain, hence the CORS header) to show
// "your delivery arrives at X" alongside the receiving checklist. Kept
// deliberately separate from the warehouse-only /api/picking-* routes,
// which have nothing to do with the store side of this.
app.get("/api/store-eta/:stopName", async (req, res) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Cache-Control", "no-store");
  const state = loadState();
  const eta = computeEtaForStop(state, decodeURIComponent(req.params.stopName));
  if (!eta) {
    return res.status(404).json({ error: "No route stop matches that store name." });
  }
  const route = getRouteById(eta.routeId);
  const stop = route?.stops.find((entry) =>
    entry.name.toLowerCase() === String(req.params.stopName).toLowerCase());
  if (eta.started && stop) {
    try {
      await applyStoreTrackingPrivacy(state, route, stop, eta);
    } catch (error) {
      // A location or trip lookup failure must never expose a van after
      // a visit that could not be checked.
      eta.trackingAvailable = false;
      eta.trackingEndsAt = new Date().toISOString();
      console.warn(`[store-tracking] ${eta.routeId}: ${error.message}`);
    }
  }
  if (eta.vanPassedLocation) {
    eta.eta = null;
    eta.stopsAway = null;
  }
  if (eta.started && !eta.delivered && eta.eta && eta.vanImei) {
    try {
      const live = route && await liveEtasForRoute(route, state, eta.vanImei);
      const current = stop && live?.byStopId[stop.id];
      if (current) {
        eta.eta = current.eta;
        eta.stopsAway = current.stopsAway;
        eta.etaSource = "live-traffic";
        eta.etaUpdatedAt = new Date(live.updatedAt).toISOString();
      }
    } catch (error) {
      console.warn(`[store-eta] ${eta.routeId}: ${error.message}`);
    }
  }
  if (eta.started && eta.eta && !eta.etaSource) {
    eta.etaSource = "route-start";
    if (Date.parse(eta.eta) < Date.now()) eta.eta = null;
  }
  res.json(eta);
});

app.get("/api/status", (req, res) => {
  const { windowStart, windowEnd, isOpen } = getOrderWindowEastern(new Date());
  const state = loadState();
  const now = Date.now();
  const gpsStaleRoutes = [...ROUTES, ...B2B_ROUTES].filter((route) => {
    const meta = state.routeMeta[route.id];
    const startedAt = Date.parse(meta?.startedAt);
    if (!Number.isFinite(startedAt) || now - startedAt > 16 * 60 * 60 * 1000 ||
        route.stops.every((stop) => state.stopStatus[stop.id]?.status === "delivered")) return false;
    const imei = VAN_TO_BOUNCIE_IMEI[state.assignments[route.id]?.van];
    if (!imei) return false;
    const vehicle = etaVehiclesCache.vehicles.find((entry) => String(entry.imei) === String(imei));
    const gpsAt = Date.parse(vehicle?.stats?.lastUpdated);
    return now - etaVehiclesCache.fetchedAt > 2 * 60 * 1000 ||
      !Number.isFinite(gpsAt) || now - gpsAt > 10 * 60 * 1000;
  }).map((route) => route.name);
  res.json({
    shopifyConfigured: Boolean(SHOP_DOMAIN && SHOPIFY_TOKEN),
    bouncieConfigured: Boolean(BOUNCIE_CLIENT_ID && BOUNCIE_CLIENT_SECRET && BOUNCIE_AUTH_CODE),
    bouncieOperational: etaVehiclesAttemptedAt === 0 ? null :
      now - etaVehiclesCache.fetchedAt < 2 * 60 * 1000,
    mapsConfigured: Boolean(GOOGLE_MAPS_API_KEY),
    mapsOperational: mapsHealth.operational,
    mapsCheckedAt: mapsHealth.checkedAt,
    mapsError: mapsHealth.error,
    gpsStaleRoutes,
    fleetTrackerUrl: FLEET_TRACKER_URL,
    serverTimeEastern: new Date().toISOString(),
    orderWindow: {
      start: windowStart.toISOString(),
      end: windowEnd.toISOString(),
      isOpen,
    },
  });
});

app.get("/picking", (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.sendFile(path.join(__dirname, "public", "picking.html"));
});
app.get("/out-of-state", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "out-of-state.html"));
});
app.get("/sku-coverage", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "sku-coverage.html"));
});
app.get("/essentials", (req, res) => {
  if (!ESSENTIALS_ROUTE_BOARD_ENABLED) return res.sendStatus(404);
  res.sendFile(path.join(ESSENTIALS_PREVIEW_DIR, "index.html"));
});
app.get("/api/essentials-shadow", async (req, res) => {
  if (!ESSENTIALS_ROUTE_BOARD_ENABLED) return res.sendStatus(404);
  try {
    const cache = await fetchTodaysStopOrders();
    // Intentionally bypass the normal state loader: it performs daily
    // migrations and may persist them. Shadow mode must remain read-only.
    let stateSnapshot = {};
    try {
      stateSnapshot = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    } catch (_) {}
    const cards = buildEssentialsShadow(
      cache.byStopName,
      (ESSENTIALS_SEPARATION_ENABLED ? stateSnapshot.essentialsPicking : stateSnapshot.picking) || {},
      (stopName) => routeInfoForStop(stopName).routeName
    );
    res.set("Cache-Control", "no-store");
    res.json({
      mode: ESSENTIALS_SEPARATION_ENABLED ? "operational" : "shadow",
      source: "regular-orders",
      mutationsEnabled: ESSENTIALS_SEPARATION_ENABLED,
      generatedAt: new Date().toISOString(),
      cards,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, mode: "shadow", mutationsEnabled: false, cards: [] });
  }
});
app.get("/essentials-preview/:asset", (req, res) => {
  if (!ESSENTIALS_ROUTE_BOARD_ENABLED) return res.sendStatus(404);
  const allowedAssets = new Set(["styles.css", "app.js"]);
  if (!allowedAssets.has(req.params.asset)) return res.sendStatus(404);
  res.sendFile(path.join(ESSENTIALS_PREVIEW_DIR, req.params.asset));
});
// Standalone Web Bluetooth diagnostic for the Phomemo M260 — NOT wired
// into the real picking/crate-label flow yet. Connects, enumerates
// every GATT service/characteristic the printer actually exposes, and
// attempts one raw ESC/POS test raster. Exists to find the real
// protocol against the real hardware before building it into the app
// for real (8/12/2026).
app.get("/bt-print-test", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "bt-print-test.html"));
});

app.use(express.static(path.join(__dirname, "public")));

// Runs independently of anyone having the app open — checks for orders
// on stops that didn't have one moments ago, and pushes a notification
// the instant one shows up, so pickers actually get notified in real
// time rather than only finding out next time they check the app.
let previousOrderStopKeys = new Set();
async function checkForNewOrdersAndNotify() {
  try {
    const cache = await fetchTodaysStopOrders();
    const currentKeys = new Set(Object.keys(cache.byStopName).filter(
      (key) => !cache.byStopName[key].retainedAfterFulfillment
    ));
    const newlyAppeared = [...currentKeys].filter((k) => !previousOrderStopKeys.has(k));

    // Skip the very first run after a fresh server start — everything
    // would look "new" then, which would fire a flood of notifications
    // for orders that have actually been sitting there for a while.
    if (previousOrderStopKeys.size > 0) {
      for (const key of newlyAppeared) {
        const order = cache.byStopName[key];
        const stopName = STOP_DISPLAY_NAME.get(key) || key;
        await sendPushToAll({
          title: (order.isB2B ? "🟢 Out of State — " : "🟠 Store Route — ") + stopName,
          body: order.isB2B
            ? "Out-of-state order just came in for " + stopName
            : "Ready to pick — order just came in for " + stopName,
          url: "/picking?stop=" + encodeURIComponent(stopName),
          icon: order.isB2B ? "/icon-192-oos.png" : "/icon-192.png",
        });
      }
    }
    previousOrderStopKeys = currentKeys;
  } catch (err) {
    console.error("checkForNewOrdersAndNotify failed:", err.message);
  }
}
setInterval(checkForNewOrdersAndNotify, 60 * 1000);
checkForNewOrdersAndNotify();

const receivingService=require('./automatic-receiving').registerAutomaticReceiving(app, {
  dir: PERSISTENT_DIR, orderQuery: shopifyGraphQL, inventoryQuery: posShopifyGraphQL, identityInventoryQuery:posShopifyGraphQL,
  exactLocation: exactStoreLocation, verifyToken: verifyLogisticsToken,
  findFoodShipment(store, ids) {
    return Object.values(completionFulfillment.read()).find(job=>job.foodShipmentVersion&&
      job.store===store&&job.orderIds.some(id=>ids.includes(id)));
  },
});

// Explicit manager-only pilot. Does not alter picking or food reconciliation.
const confirmedLineService=require('./confirmed-line-receiving').createConfirmedLineReceiving({
  dir:PERSISTENT_DIR,durable:!process.env.RAILWAY_ENVIRONMENT_ID||PERSISTENT_DIR==='/data',
  orderQuery:shopifyGraphQL,inventoryQuery:posShopifyGraphQL,exactLocation:exactStoreLocation,
  exactItem:exactInventoryItem,activate:activateSellUnitAtStore,convert:convertOneReceivedLine,
  loadCanonical:loadPosLedger,receivingService,
  hasPriorProof:orderId=>['completion-fulfillments-v1.json','store-flow-credit-proofs.json','holbrook-flow-credit-proofs.json','huntington-fulfillment-credits-v1.json']
    .some(name=>{const file=path.join(PERSISTENT_DIR,name);if(!fs.existsSync(file))return false;return Object.values(JSON.parse(fs.readFileSync(file,'utf8'))).some(e=>e.orderId===orderId||e.orderIds?.includes(orderId));}),
});
function confirmedLineManager(req,res,next){
  const identity=verifyLogisticsToken(String(req.get('authorization')||'').replace(/^Bearer /,''),'reports.manage');
  if(!identity||identity.role!=='manager')return res.status(403).json({error:'Receiving manager authorization required'});
  next();
}
require('./facts-report-export').registerFactsReportExport(app, {
  readReports:()=>[],
  readLineReceipts:()=>{
    const file=path.join(PERSISTENT_DIR,'confirmed-line-receipts-v1.json');
    try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){if(error.code==='ENOENT')return {};throw error;}
  },
  verifyToken:verifyLogisticsToken,
});
app.get('/api/confirmed-line-receiving',confirmedLineManager,(_req,res)=>res.json({receipt:confirmedLineService.get()}));
app.post('/api/confirmed-line-receiving',confirmedLineManager,async(req,res)=>{
  if(!ESSENTIALS_POS_CONVERSION_ENABLED||!ESSENTIALS_SEPARATION_ENABLED)return res.status(503).json({error:'Retail conversion is disabled'});
  try{res.json({ok:true,receipt:await confirmedLineService.run(req.body)});}
  catch(e){res.status(409).json({ok:false,error:e.message,receipt:confirmedLineService.get()});}
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Route board running on port ${PORT}`);
});
