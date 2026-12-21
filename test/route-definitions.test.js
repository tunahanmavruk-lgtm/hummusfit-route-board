const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
const localBoard = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const outOfStateBoard = fs.readFileSync(path.join(__dirname, "..", "public", "out-of-state.html"), "utf8");

test("board reset requires the protected manager bridge", () => {
  assert.match(server, /ROUTE_BOARD_WRITE_TOKEN/);
  assert.match(server, /app\.post\("\/api\/reset-day", authorizedBoardReset/);
  assert.match(server, /timingSafeEqual/);
  assert.doesNotMatch(localBoard, /id="resetBtn"/);
  assert.doesNotMatch(outOfStateBoard, /id="resetBtn"/);
  assert.doesNotMatch(localBoard, /fetch\('\/api\/reset-day'/);
  assert.doesNotMatch(outOfStateBoard, /fetch\('\/api\/reset-day'/);
});
const board = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");

test("keeps the current Long Island routes grouped in delivery order", () => {
  assert.match(server, /name: "Route #1"[\s\S]*?Deer Park[\s\S]*?Lindenhurst[\s\S]*?Islip/);
  assert.match(server, /name: "Route #2"[\s\S]*?Lynbrook[\s\S]*?Island Park[\s\S]*?Bellmore[\s\S]*?Ozone Park/);
  assert.match(server, /name: "Route #3"[\s\S]*?time: "8:00 AM"[\s\S]*?Woodbury[\s\S]*?Total Nutrition Syosset[\s\S]*?Huntington[\s\S]*?Farmingdale[\s\S]*?Hicksville/);
  assert.match(server, /name: "Total Nutrition Syosset"[^\n]*deliveryDays: \[2, 4\]/);
});

test("crate labels identify out-of-state routes", () => {
  assert.match(server, /const b2bRoutes = B2B_ROUTES\.filter/);
  assert.match(server, /routeName: `Out of State · \$\{b2bRoutes\[0\]\.name\}`/);
  assert.match(server, /routeName: "Out of State"/);
});

test("Route #4 starts at Crunch Fitness and keeps the other stops in order", () => {
  const r4 = server.match(/id: "r4",[\s\S]*?\n  \},/)[0];
  assert.match(r4, /responsibleDriver: "Berke or Hazar"/);
  assert.match(r4, /fixedStopOrder: true/);
  assert.match(r4, /name: "Crunch Fitness"[^\n]*3174 Middle Country Rd[\s\S]*?name: "Selden"[\s\S]*?name: "Miller Place"[\s\S]*?name: "Lake Grove"[^\n]*2810 Middle Country Rd/);
  assert.match(r4, /id: "r5-lake-grove-v2"[^\n]*Drop off Lake Grove's order/);
  assert.doesNotMatch(r4, /isServiceStop|swap/i);
  assert.match(server, /planRouteWithGoogle\(route, !route\.fixedStopOrder\)/);
});

test("Route #5 keeps Richie and delivers Ronkonkoma then Holbrook without a Lake Grove stop", () => {
  const r5 = server.match(/id: "r5",[\s\S]*?\n  \},/)[0];
  assert.match(r5, /responsibleDriver: "Richie"[\s\S]*?defaultDriver: "Chavez, Richy C"/);
  assert.match(r5, /name: "Ronkonkoma"[^\n]*instruction: "Product drop-off\."[\s\S]*?name: "Holbrook"[^\n]*instruction: "Product drop-off\."/);
  assert.doesNotMatch(r5, /Lake Grove|r5-lake-grove-service/);
});

test("invalidates cached navigation when a permanent route changes", () => {
  assert.match(server, /function cachedRouteMatchesDefinition/);
  assert.match(server, /!cachedRouteMatchesDefinition\(state\.routeMeta\[routeId\], route\)/);
  assert.match(board, /meta\.optimizedStopIds\.every/);
});

test("uses the warehouse picker roster requested for order picking", () => {
  const pickerBlock = server.match(/const PICKERS = \[([\s\S]*?)\];/)[1];
  assert.match(pickerBlock, /"Alper"/);
  assert.doesNotMatch(pickerBlock, /Gabriel|Hakan/i);
  assert.match(pickerBlock, /"Ufuk"/);
  assert.doesNotMatch(pickerBlock, /Flores Morales, Carlos E/);
  assert.doesNotMatch(pickerBlock, /Hermosa Melendez, Edson D/);
  assert.doesNotMatch(pickerBlock, /Tanglay, Serol/);
  assert.doesNotMatch(pickerBlock, /Ali Dumez/);
});

test("shows Monday out-of-state work from Friday through delivery day", () => {
  assert.match(server, /todayDow === 5 \|\| todayDow === 6/);
  assert.match(server, /day: 1, dayLabel: "Preparing for Monday"/);
  assert.match(server, /routes: visibleRoutes/);
  assert.match(server, /dayLabel: "Tomorrow — " \+ dayNames\[tomorrowDow\]/);
});

test("routes B2B orders with all shared-ZIP stops preserved", () => {
  const zipFallbackCheck = server.indexOf("B2B_ZIP_TO_STOP.get(zip)");
  assert.match(server, /selectB2BStop\(\{[\s\S]*?orderTags,[\s\S]*?customerTags,[\s\S]*?zipCandidates,/);
  assert.ok(zipFallbackCheck >= 0, "shipping ZIP candidates must be passed to the resolver");
  assert.match(server, /B2B_ZIP_TO_STOP\.set\(zipMatch\[1\], new Set\(\)\)/);
});

test("keeps picked orders visible on the route board through delivery", () => {
  assert.doesNotMatch(server, /LOCAL_LOOKBACK_DAYS|B2B_LOOKBACK_DAYS|created_at:>/);
  assert.match(server, /status:any -status:cancelled -fulfillment_status:fulfilled/);
  assert.match(server, /order\.displayFulfillmentStatus !== "FULFILLED"/);
  assert.match(server, /isEligible: \(key\) => Boolean\(VALID_STOP_NAMES\.get\(key\)\?\.isB2B\)/);
  assert.match(server, /fulfillmentResults\.every\(\(result\) => result\.ok\)/);
  assert.match(server, /mergeRecentCompletedOrders\(activeByStopName, loadArchive\(\)/);
  assert.match(server, /removedFromBoard: false/);
  assert.match(server, /retainedForDelivery: shopifyFulfilled/);
  assert.match(server, /const archived = archive\[key\]/);
  assert.match(server, /archiveCompletedOrder\(key,[\s\S]*sourceOrder\)/);
  assert.match(outOfStateBoard, /function rebuildRoutesData\(\)/);
  assert.match(outOfStateBoard, /hasOpenOrder = route\.stops\.some/);
  assert.match(outOfStateBoard, /dayLabel: 'Orders awaiting delivery'/);
  assert.match(outOfStateBoard, /rebuildRoutesData\(\)/);
});

test("uses current Bouncie names and identifiers as the ten-vehicle fleet source of truth", () => {
  for (const name of [
    "#1 Mercedes Blue", "#3 Mercedes Small2", "#2 Mercedes Small",
    "#6 Black Ford", "#9 Transit 350 - (1)", "#7 White Mercedes",
    "#8 2016 Ford Transit", "#4 Mercedes Orange", "Ram", "#5 White Ford Transit",
  ]) assert.ok(server.includes(`name: "${name}"`), `missing ${name}`);
  assert.match(server, /"Darian — Ford Transit": "#5 White Ford Transit"/);
  assert.match(server, /name: "#5 White Ford Transit", imei: "865612075691275"/);
  assert.doesNotMatch(server, /865612072360866/);
  assert.match(localBoard, /syncFleetFromBouncie/);
  assert.match(outOfStateBoard, /fetch\('\/api\/van-status'\)/);
  assert.match(localBoard, /liveNames\.concat\(fleetData\)/);
  assert.match(outOfStateBoard, /liveNames\.concat\(fleetData\)/);
  assert.match(outOfStateBoard, /\/api\/driver-track\//);
  assert.match(localBoard, /\/api\/driver-track\//);
  assert.match(server, /fleetVehicleIds: VAN_TO_BOUNCIE_IMEI/);
});


test("Crunch orders require a store identity at the gym's exact address", () => {
  const vm = require("node:vm");
  const matcher = vm.runInNewContext(
    server.match(/function isCrunchFitnessStoreOrder\([\s\S]*?\n\}/)[0] + ";isCrunchFitnessStoreOrder",
    { normalizeOrderTags: require("../order-lifecycle").normalizeOrderTags },
  );
  const shippingAddress = {address1: "3174 middle country road", city: "lake grove", company: "crunch lake grove", provinceCode: "NY", zip: "11755"};
  assert.equal(matcher({shippingAddress, customer: {tags: ["wholesale"]}}), true);
  assert.equal(matcher({shippingAddress: {...shippingAddress, company: ""}, tags: ["Crunch Fitness"]}), true);
  assert.equal(matcher({shippingAddress: {...shippingAddress, address1: "2810 Middle Country Rd"}, tags: ["Crunch Fitness"]}), false);
  assert.equal(matcher({shippingAddress: {...shippingAddress, company: ""}, tags: ["wholesale"]}), false);
  assert.equal(matcher({shippingAddress: {...shippingAddress, city: "Selden"}}), false);
  assert.equal(matcher({tags: ["Crunch Fitness"]}), false);
});
