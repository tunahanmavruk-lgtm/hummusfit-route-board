const test = require("node:test");
const assert = require("node:assert/strict");
const { caseMapping, receiptLines, receiptKey, validateCaseAndUnit, adjustmentPlan, POS_STORE_LOCATIONS } = require("../essentials-pos-conversion");

const coca = {
  title: "Coca-Cola Plus Japan 8-pack", sku: "SS-4890008101306-CS8", quantity: 3,
  productCollections: ["Retail Essentials"],
};
const dreamwich = {
  title: "BUILT Dreamwich 12-count case", sku: "BUILT-PFB0374-CS12", quantity: 2,
  productCollections: ["Retail Essentials"],
};
const supplies = {
  title: "Store paper supplies", sku: "PAPER-CS24", quantity: 1,
  productCollections: ["Other Essentials"],
};
const food = { title: "Chicken meal", sku: "MEAL-001", quantity: 4 };
const key = (item) => `${item.title}::${item.sku || ""}`;
const read = (dict, item, index) => dict?.[key(item)] ?? dict?.[index];

test('restored verified catalog remains available without reverting physical barcode fixes', () => {
  for (const mapping of require('../verified-retail-case-mappings-2026-10-12.json')) {
    const actual=caseMapping({...coca,sku:mapping.caseSku});
    assert.equal(actual.unitsPerCase,mapping.unitsPerCase);
    assert.equal(actual.unitVariantId,mapping.unitVariantId);
    assert.equal(actual.unitBarcode,mapping.unitBarcode);
  }
  assert.equal(caseMapping({...coca,sku:'HF-NYB-GHOST-1000-C12'}).unitBarcode,'810169606353');
  assert.equal(caseMapping({...coca,sku:'SD-PEACH-60G-CS8'}).unitSku,'860014183430');
});

test('Deer Park replacement Quest case maps only the fulfilled active variant to eight bags', () => {
  const mapping = caseMapping({ ...coca, sku: 'HF-NYB-QUEST3003-C8' });
  assert.deepEqual([
    mapping.caseVariantId, mapping.archivedCaseVariantId, mapping.unitVariantId,
    mapping.unitSku, mapping.unitsPerCase, mapping.lookupByVariantId,
  ], [
    'gid://shopify/ProductVariant/51551051120887',
    'gid://shopify/ProductVariant/51259610169591',
    'gid://shopify/ProductVariant/50613940682999', '888849000319', 8, true,
  ]);
});

test('new NYB Barebells cases convert to the exact active POS bar variants', () => {
  for (const [caseSku, caseId, unitId, unitSku] of [
    ['HF-NYB-NOCCO-206-C12', '52178530959607', '50344199979255', '850000429260'],
    ['HF-NYB-NOCCO-404-C12', '52178530992375', '50344222556407', '850054108548'],
  ]) {
    const line = { ...caseMapping({ ...coca, sku: caseSku }), receivedCases: 1 };
    assert.deepEqual([line.caseVariantId, line.unitVariantId, line.unitSku, line.unitBarcode,
      line.unitsPerCase, line.lookupByVariantId],
    [`gid://shopify/ProductVariant/${caseId}`, `gid://shopify/ProductVariant/${unitId}`,
      unitSku, unitSku, 12, true]);
    const plan = adjustmentPlan(line, { id: 'case', available: 1, unitCost: 23, mappingPending: false },
      { id: 'bar', available: 0, price: 3.64 }, 'store-location', 'receipt-key');
    assert.deepEqual(plan.input.changes.map(change => change.delta), [-1, 12]);
  }
});

test('Zen Waffle conversion pins the active POS variant past the archived SKU duplicate', () => {
  for (const [flavor, archivedId] of [
    ['CLASSIC', '51236532453623'], ['CHOCC', '51236532519159'],
    ['COCONUT', '51236532584695'], ['BLUE', '51236532650231'],
  ]) {
    const mapping = caseMapping({ ...coca, sku: `ZEN-${flavor}-3PK-CS` });
    assert.equal(mapping.lookupByVariantId, true);
    assert.equal(mapping.archivedUnitVariantId, `gid://shopify/ProductVariant/${archivedId}`);
    assert.equal(mapping.unitsPerCase, 12);
  }
});

test('Sour Drops store cases credit only the consolidated POS tin variants', () => {
  for (const [flavor, caseId, oldCaseId, unitId, upc] of [
    ['RASPBERRY', '52103937458423', '52009761341687', '52103937523959', '860014183447'],
    ['GREENAPPLE', '52103937491191', '52009768976631', '52103937556727', '860014183423'],
  ]) {
    const line = { ...caseMapping({ ...coca, sku: `SD-${flavor}-60G-CS8` }), receivedCases: 1 };
    assert.deepEqual([line.caseVariantId, line.archivedCaseVariantId, line.unitVariantId,
      line.unitSku, line.unitBarcode, line.unitsPerCase, line.lookupByVariantId],
    [`gid://shopify/ProductVariant/${caseId}`, `gid://shopify/ProductVariant/${oldCaseId}`,
      `gid://shopify/ProductVariant/${unitId}`, upc, upc, 8, true]);
    const plan = adjustmentPlan(line, { id: 'case', available: 1, unitCost: 23.92, mappingPending: false },
      { id: 'tin', available: 0, price: 4.99 }, 'store-location', 'receipt-key');
    assert.deepEqual(plan.input.changes.map(change => change.delta), [-1, 8]);
  }
});

test('recent invoice-backed store packs and drink cases credit their exact sell units', () => {
  for (const [caseSku, unitSku, unitsPerCase, cost, price] of [
    ['MF-7760007-P1', 'MF-7760007-EA', 1, 15.99, 24.99],
    ['MF-7760013-P1', 'MF-7760013-EA', 1, 15.99, 24.99],
    ['MF-2630015-P1', 'MF-2630015-EA', 1, 11.52, 14.99],
    ['MF-2630020-P1', 'MF-2630020-EA', 1, 11.52, 14.99],
    ['MF-2630013-P1', 'MF-2630013-EA', 1, 11.52, 14.99],
    ['MF-2630002-P1', 'MF-2630002-EA', 1, 11.52, 14.99],
    ['MF-2630019-P1', 'MF-2630019-EA', 1, 11.52, 14.99],
    ['HF-SUFFOLK-0042462-REDBULL-1-CS24', 'RB-IMPORT-APPLE-MUSCAT-GRAPE-CAN', 24, 72, 4.99],
    ['HF-SUFFOLK-0042462-REDBULL-3-CS24', 'RB-IMPORT-SUMMER-BERRY-CAN', 24, 72, 4.99],
    ['MF-5750060-CS24', 'MF-5750060-EA', 24, 55.58, 3.99],
  ]) {
    const line = { ...caseMapping({ ...coca, sku: caseSku }), receivedCases: 2 };
    assert.equal(line.unitSku, unitSku);
    assert.equal(line.unitsPerCase, unitsPerCase);
    assert.equal(line.lookupByVariantId, true);
    const plan = adjustmentPlan(line, { id: 'case', available: 2, unitCost: cost, mappingPending: false },
      { id: 'unit', available: 0, price }, 'store-location', 'receipt-key');
    assert.deepEqual(plan.input.changes.map(change => change.delta), [-2, 2 * unitsPerCase]);
  }
  assert.equal(caseMapping({ ...coca, sku: 'MF-5750060-CS24' }).archivedUnitVariantId,
    'gid://shopify/ProductVariant/52103330070775');
});

test('received Cold Brew cases convert to the exact POS can barcode at the destination store', () => {
  const item = { ...coca, title: 'Cold Brew Coffee Sugar Free', sku: '8850228009345-CS24', quantity: 2 };
  const order = { orderId: 'synthetic-cold-brew', lineItems: [item] };
  const pick = { orderId: order.orderId, completedAt: '2026-12-14T20:00:00Z',
    itemStatus: { 0: 'picked' }, itemScannedCount: { 0: 2 } };
  assert.throws(() => receiptLines(order, pick, null, read), /Verified received case counts/);
  assert.throws(() => receiptLines(order, pick, { [item.sku]: 3 }, read), /Invalid received case count/);
  const [line] = receiptLines(order, pick, { [item.sku]: 1 }, read);
  assert.deepEqual([line.caseVariantId, line.unitVariantId, line.unitSku, line.unitBarcode, line.lookupByVariantId],
    ['gid://shopify/ProductVariant/52549260280055', 'gid://shopify/ProductVariant/52547026518263',
      '8850228009345', '8850228009345', true]);
  const receipt = receiptKey('Islip', order.orderId, item.sku);
  assert.equal(receipt, receiptKey('Islip', order.orderId, item.sku));
  assert.notEqual(receipt, receiptKey('Lake Grove', order.orderId, item.sku));
  const plan = adjustmentPlan(line, { id: 'case', available: 2, unitCost: 72 },
    { id: 'can', available: 0, price: 4.99 }, 'store-location', receipt);
  assert.equal(plan.units, 24);
  assert.deepEqual(plan.input.changes, [
    { inventoryItemId: 'case', locationId: 'store-location', delta: -1, changeFromQuantity: 2 },
    { inventoryItemId: 'can', locationId: 'store-location', delta: 24, changeFromQuantity: 0 },
  ]);
});

test('remaining active cases convert only to the verified flavor and unit pack', () => {
  for (const [caseSku, unitSku, pack, cost, price, archivedCase] of [
    ['HF-FANTA-KR-ZERO-PEACH-CS6', 'HF-FANTA-KR-ZERO-PEACH-EA', 6, 8, 3.49,
      'gid://shopify/ProductVariant/51392284655863'],
    ['HF-SOURSTRIPS-DREAMBERRY-CS12', '850060777554', 12, 26, 4.15,
      'gid://shopify/ProductVariant/51392383942903'],
    ['HF-NYB-NOCCO-406-C12', '850075778829', 12, 23, 3.64, undefined],
    ['HF-SUFFOLK-DORITOS-PROTEIN-NACHO-CS24', '028400803946', 24, 33.60, 2.99, undefined],
  ]) {
    const line = { ...caseMapping({ ...coca, sku: caseSku }), receivedCases: 1 };
    assert.equal(line.unitSku, unitSku);
    assert.equal(line.unitBarcode, /\d{12,14}/.test(unitSku) ? unitSku : '8801094000363');
    assert.equal(line.unitsPerCase, pack);
    assert.equal(line.archivedCaseVariantId, archivedCase);
    const plan = adjustmentPlan(line, { id: 'case', available: 1, unitCost: cost, mappingPending: false },
      { id: 'unit', available: 0, price }, 'store-location', 'receipt-key');
    assert.deepEqual(plan.input.changes.map(change => change.delta), [-1, pack]);
  }
  assert.equal(caseMapping({ ...coca, sku: 'HF-SOURSTRIPS-DREAMBERRY-CS12' })
    .allowSharedProductMappingPendingTag, true);
});

test('invoice-backed Bucked Up one-bag store packs map three received packs to three POS bags', () => {
  for (const [caseSku, caseId, unitId, unitSku, barcode] of [
    ['MF-5960570-P1','52103329644791','51279797092599','810203842808','810203842808'],
    ['MF-5960571-P1','52103329677559','51279797125367','810203842815','810203842815'],
    ['MF-5960573-P1','52103329710327','52103330005239','MF-5960573-EA','810203842839'],
  ]) {
    const line = { ...caseMapping({ ...coca, sku: caseSku }), receivedCases: 3 };
    assert.deepEqual([line.caseVariantId,line.unitVariantId,line.unitSku,line.unitBarcode,line.unitsPerCase],
      [`gid://shopify/ProductVariant/${caseId}`,`gid://shopify/ProductVariant/${unitId}`,unitSku,barcode,1]);
    const plan = adjustmentPlan(line,{id:'case',available:3,unitCost:2.99,mappingPending:false},
      {id:'bag',available:0,price:4.99},'Deer Park','one-bag-proof');
    assert.deepEqual(plan.input.changes.map(change=>change.delta),[-3,3]);
  }
});

test('Bucked Up P3 packs stay distinct from historical C6 orders and pending catalog stays blocked', () => {
  const variants = [
    ['700', '810203842808', '51376821272823', '51279797092599', '51259609612535'],
    ['701', '810203842815', '51376821305591', '51279797125367', '51259609645303'],
  ];
  for (const [flavor, unitSku, p3Id, unitId, c6Id] of variants) {
    const p3Sku = `HF-NYB-BUCKEDUP-${flavor}-P3`;
    const c6Sku = `HF-NYB-BUCKEDUP-${flavor}-C6`;
    const p3 = caseMapping({ ...coca, sku: p3Sku });
    const c6 = caseMapping({ ...coca, sku: c6Sku });
    assert.deepEqual([p3.unitSku, p3.unitsPerCase, p3.caseVariantId, p3.unitVariantId, p3.unitBarcode],
      [unitSku, 3, `gid://shopify/ProductVariant/${p3Id}`, `gid://shopify/ProductVariant/${unitId}`, unitSku]);
    assert.deepEqual([c6.unitSku, c6.unitsPerCase, c6.caseVariantId, c6.unitVariantId],
      [unitSku, 6, `gid://shopify/ProductVariant/${c6Id}`, `gid://shopify/ProductVariant/${unitId}`]);
    assert.notEqual(receiptKey('Island Park', 'same-order', p3Sku), receiptKey('Island Park', 'same-order', c6Sku));
    assert.equal(p3.allowSharedProductMappingPendingTag, undefined);
    assert.throws(() => adjustmentPlan({ ...p3, receivedCases: 1 },
      { id: 'new-case', available: 1, unitCost: 6.51, mappingPending: true },
      { id: 'pos-unit', available: 0, price: 4.99 }, 'store-location', 'receipt-key'), /mapping is still pending/);
  }
});

test("maps a Retail Essentials case to its exact sell-unit SKU and quantity", () => {
  const mango = caseMapping({ ...coca, sku: "HF-SOURSTRIPS-TROPICALMANGO-CS12" });
  assert.deepEqual({ unitSku: mango.unitSku, unitsPerCase: mango.unitsPerCase,
    caseVariantId: mango.caseVariantId, unitVariantId: mango.unitVariantId,
    unitBarcode: mango.unitBarcode }, {
    unitSku: "860001800531", unitsPerCase: 12,
    caseVariantId: "gid://shopify/ProductVariant/51393643413751",
    unitVariantId: "gid://shopify/ProductVariant/50348807356663",
    unitBarcode: "860001800531",
  });
  assert.equal(caseMapping(coca).unitSku, "4890008101306");
  assert.equal(caseMapping(coca).unitsPerCase, 8);
  assert.equal(caseMapping(coca).unitBarcode, "4890008101306");
  assert.equal(caseMapping(coca).unitVariantId, "gid://shopify/ProductVariant/51028267499767");
  assert.equal(caseMapping(coca).allowMissingBarcode, undefined);
  assert.equal(caseMapping(dreamwich).unitsPerCase, 12);
  assert.equal(caseMapping(dreamwich).allowMissingBarcode, undefined);
  assert.equal(caseMapping(dreamwich).unitSku, "840229307418");
  assert.equal(caseMapping(dreamwich).unitBarcode, "840229307418");
  assert.equal(caseMapping(dreamwich).requirePosSellUnitTag, true);
  assert.equal(caseMapping({ ...dreamwich, sku: "SS-8806002023472-CS24" }).allowMissingBarcode, true);
  assert.equal(caseMapping({ ...dreamwich, sku: "SD-PEACH-60G-CS8" }).unitBarcode, "860014183430");
  const celsius = caseMapping({ ...coca, sku: "HF-NYB-CELSIUS-141-C12" });
  assert.deepEqual({ unitSku: celsius.unitSku, unitsPerCase: celsius.unitsPerCase,
    caseVariantId: celsius.caseVariantId, unitVariantId: celsius.unitVariantId,
    unitBarcode: celsius.unitBarcode }, {
    unitSku: "889392002379", unitsPerCase: 12,
    caseVariantId: "gid://shopify/ProductVariant/51259609678071",
    unitVariantId: "gid://shopify/ProductVariant/50500192633079",
    unitBarcode: "889392002379",
  });
  assert.equal(celsius.allowSharedProductMappingPendingTag, true);
  assert.match(caseMapping({ ...coca, sku: "HF-NYB-CELSIUS-UNVERIFIED-C12" }).error, /mapping/);
  const moodz = caseMapping({ ...coca, sku: "MOODZ-STRAWBERRY-CS10" });
  assert.equal(moodz.unitSku, "MOODZ-STRAWBERRY-EA");
  assert.equal(moodz.unitsPerCase, 10);
  assert.equal(moodz.unitBarcode, "850075436248");
  assert.equal(moodz.requirePosSellUnitTag, true);
  assert.equal(caseMapping(supplies), null);
  assert.equal(caseMapping(food), null);
  assert.match(caseMapping({ ...coca, sku: "unmapped" }).error, /mapping/);
  assert.match(caseMapping({ ...coca, sku: "UNVERIFIED-CS8" }).error, /approved/);
});

test("new Suffolk puffcorn and gummies convert only their verified case variants", () => {
  const pairs = [
    ["HF-SUFFOLK-0042462-LIKEAIR-1-CS6", "850014335014", 6, "51939923427575", "51940025532663", 18.60, 5.99],
    ["HF-SUFFOLK-0042462-LIKEAIR-2-CS6", "850014335021", 6, "51939923460343", "51940025729271", 18.60, 5.99],
    ["HF-SUFFOLK-0042462-SMARTSWEETS-1-CS12", "669809200211", 12, "51939923689719", "51940022583543", 29.00, 4.15],
    ["HF-SUFFOLK-0042462-SMARTSWEETS-2-CS12", "669809200815", 12, "51939923722487", "51940023271671", 29.00, 4.15],
  ];
  for (const [sku, upc, units, caseId, unitId, caseCost, unitPrice] of pairs) {
    const line = { ...caseMapping({ ...coca, sku }), receivedCases: 1 };
    assert.deepEqual([line.unitSku, line.unitsPerCase, line.caseVariantId, line.unitVariantId, line.unitBarcode, line.lookupByVariantId],
      [upc, units, `gid://shopify/ProductVariant/${caseId}`, `gid://shopify/ProductVariant/${unitId}`, upc, true]);
    const plan = adjustmentPlan(line,
      { id: `case:${caseId}`, available: 1, unitCost: caseCost },
      { id: `unit:${unitId}`, available: 0, price: unitPrice },
      "gid://shopify/Location/1", receiptKey("Selden", "gid://shopify/Order/1", sku));
    assert.deepEqual(plan.input.changes.map(({ inventoryItemId, locationId, delta }) => ({ inventoryItemId, locationId, delta })), [
      { inventoryItemId: `case:${caseId}`, locationId: "gid://shopify/Location/1", delta: -1 },
      { inventoryItemId: `unit:${unitId}`, locationId: "gid://shopify/Location/1", delta: units },
    ]);
  }
});

test("East Islip's nine blocked cases have exact approved POS identities and pack sizes", () => {
  const expected = [
    ["HF-NYB-CELL-4909-C12", "842595141467", 12, "51259609546999", "51279794733303"],
    ["HF-NYB-CELSIUS-131-C12", "889392001563", 12, "51259609809143", "51279794667767"],
    ["HF-NYB-CELSIUS-1004-C12", "889392000320", 12, "51259609841911", "51279794700535"],
    ["HF-NYB-GHOST-1000-C12", "810169606353", 12, "51259609940215", "51280871325943"],
    ["MOODZ-BERRY-CS10", "850075436262", 10, "51284140753143", "51284140884215"],
    ["PS-075720000814-CS48", "075720000814", 48, "50514177261815", "50301570744567"],
    ["HF-NYB-QUEST3100-C8", "888849006649", 8, "51259610235127", "50344585953527"],
    ["HF-NYB-QUEST3104-C8", "888849011063", 8, "51259610267895", "50344586019063"],
    ["SD-PEACH-60G-CS8", "860014183430", 8, "51242444226807", "51259503444215"],
  ];
  for (const [sku, barcode, pack, caseId, unitId] of expected) {
    const line = caseMapping({ ...coca, sku });
    assert.equal(line.unitsPerCase, pack);
    assert.equal(line.unitBarcode, barcode);
    assert.equal(line.caseVariantId, `gid://shopify/ProductVariant/${caseId}`);
    assert.equal(line.unitVariantId, `gid://shopify/ProductVariant/${unitId}`);
    assert.equal(line.allowMissingBarcode, undefined);
  }
  assert.equal(caseMapping({ ...coca, sku: "HF-NYB-CELSIUS-UNVERIFIED-C12" }).error.includes("mapping"), true);
});

test("Ronkonkoma's confirmed one-case receipts plan exact same-location case-to-unit exchanges", () => {
  const cases = [
    { sku: "HF-NYB-CELSIUS-141-C12", unitCost: 14, unitPrice: 3.50, unitAvailable: 4, units: 12 },
    { sku: "MOODZ-STRAWBERRY-CS10", unitCost: 29.90, unitPrice: 5.99, unitAvailable: 0, units: 10 },
  ];
  for (const item of cases) {
    const line = { ...caseMapping({ ...coca, sku: item.sku }), receivedCases: 1 };
    const plan = adjustmentPlan(line,
      { id: `case:${item.sku}`, available: 1, unitCost: item.unitCost },
      { id: `unit:${item.sku}`, available: item.unitAvailable, price: item.unitPrice },
      "ronkonkoma-pos-location", receiptKey("Ronkonkoma", "gid://shopify/Order/8068796645623", item.sku));
    assert.equal(plan.units, item.units);
    assert.deepEqual(plan.input.changes.map(({ locationId, delta }) => ({ locationId, delta })), [
      { locationId: "ronkonkoma-pos-location", delta: -1 },
      { locationId: "ronkonkoma-pos-location", delta: item.units },
    ]);
    if (item.sku === "HF-NYB-CELSIUS-141-C12") {
      assert.doesNotThrow(() => validateCaseAndUnit(line,
        { id: "case", available: 1, unitCost: 14, mappingPending: true },
        { id: "unit", available: 4, price: 3.50 }));
    }
  }
});

test("uses separate Essentials pick state and excludes food and Other Essentials", () => {
  const order = { orderId: "gid://shopify/Order/1", lineItems: [food, coca, supplies, dreamwich] };
  const record = {
    orderId: order.orderId, completedAt: "2026-10-04T12:00:00Z",
    itemStatus: { [key(coca)]: "picked", [key(supplies)]: "picked", [key(dreamwich)]: "picked" },
    itemScannedCount: { [key(coca)]: 3, [key(supplies)]: 1, [key(dreamwich)]: 2 },
  };
  const result = receiptLines(order, record, {
    "SS-4890008101306-CS8": 3, "BUILT-PFB0374-CS12": 2,
  }, read);
  assert.equal(result.length, 2);
  assert.equal(result[0].receivedCases * result[0].unitsPerCase, 24);
  assert.equal(result[1].receivedCases * result[1].unitsPerCase, 24);
  assert.throws(() => receiptLines(order, record, { "SS-4890008101306-CS8": 4, "BUILT-PFB0374-CS12": 2 }, read), /Invalid received/);
  assert.throws(() => receiptLines(order, record, { "SS-4890008101306-CS8": 3, "BUILT-PFB0374-CS12": 2, "PAPER-CS24": 1 }, read), /Unexpected/);
  assert.throws(() => receiptLines(order, { ...record, orderId: "wrong" }, { "SS-4890008101306-CS8": 3 }, read), /exact order/);
});

test("a SKU-less retail case reports its mapping gap without blocking an approved case", () => {
  const water = { title: "CASE — Poland Spring Water — 48 × 16.9 oz", sku: null, quantity: 1,
    productCollections: ["Retail Essentials"] };
  const order = { orderId: "gid://shopify/Order/2", lineItems: [coca, water] };
  const record = {
    orderId: order.orderId, completedAt: "2026-10-04T22:00:00Z",
    itemStatus: { [key(coca)]: "picked", [key(water)]: "picked" },
    itemScannedCount: { [key(coca)]: 3, [key(water)]: 1 },
  };
  const counts = { [coca.sku]: 3, [water.title]: 1 };
  const lines = receiptLines(order, record, counts, read);
  assert.equal(lines[0].unitSku, "4890008101306");
  assert.equal(lines[0].receivedCases, 3);
  assert.equal(lines[1].caseSku, water.title);
  assert.match(lines[1].error, /missing a Shopify SKU/);
  assert.throws(() => receiptLines(order, record, { ...counts, null: 1 }, read), /Unexpected receipt SKU/);
});

test("idempotency key is stable per store, order, and case SKU", () => {
  const a = receiptKey("Holbrook", "order-1", coca.sku);
  assert.equal(a, receiptKey("Holbrook", "order-1", coca.sku));
  assert.notEqual(a, receiptKey("Islip", "order-1", coca.sku));
  assert.notEqual(a, receiptKey("Holbrook", "order-2", coca.sku));
});

test("only the 14 active Hummus Fit store POS locations can receive sell units", () => {
  assert.equal(Object.keys(POS_STORE_LOCATIONS).length, 14);
  assert.equal(POS_STORE_LOCATIONS.Islip, "Hummus Fit East Islip");
  assert.equal(POS_STORE_LOCATIONS.Holbrook, "Hummus Fit Holbrook");
  assert.equal(POS_STORE_LOCATIONS.Brookfield, undefined);
  assert.equal(POS_STORE_LOCATIONS.Fishkill, undefined);
  assert.equal(POS_STORE_LOCATIONS["Shipping Warehouse"], undefined);
});

test("one adjustment atomically removes cases and adds units at the same POS location with CAS", () => {
  const line = { ...caseMapping(coca), receivedCases: 3 };
  const plan = adjustmentPlan(line, { id: "case-item", available: 3, unitCost: 14.8 }, { id: "unit-item", available: 5, price: 3.25 }, "holbrook-location", "receipt-key");
  assert.equal(plan.units, 24);
  assert.equal(plan.input.name, "available");
  assert.deepEqual(plan.input.changes, [
    { inventoryItemId: "case-item", locationId: "holbrook-location", delta: -3, changeFromQuantity: 3 },
    { inventoryItemId: "unit-item", locationId: "holbrook-location", delta: 24, changeFromQuantity: 5 },
  ]);
  assert.throws(() => adjustmentPlan(line, { id: "case-item", available: 2, unitCost: 14.8 }, { id: "unit-item", available: 0, price: 3.25 }, "holbrook-location", "receipt-key"), /not arrived/);
  assert.throws(() => adjustmentPlan(line, { id: "case-item", available: 3, unitCost: 44.4 }, { id: "unit-item", available: 0, price: 3.25 }, "holbrook-location", "receipt-key"), /case-derived unit cost/);
  assert.throws(() => adjustmentPlan(line, { id: "case-item", available: 3, unitCost: 14.8, mappingPending: true }, { id: "unit-item", available: 0, price: 3.25 }, "holbrook-location", "receipt-key"), /mapping is still pending/);
});

test("an inactive sell-unit location can be validated before zero-stock activation, but not adjusted", () => {
  const line = { ...caseMapping(coca), receivedCases: 1 };
  const caseItem = { id: "case-item", available: 1, unitCost: 14.8 };
  const inactiveUnit = { id: "unit-item", available: null, price: 3.25 };
  assert.doesNotThrow(() => validateCaseAndUnit(line, caseItem, inactiveUnit));
  assert.throws(() => adjustmentPlan(line, caseItem, inactiveUnit, "holbrook-location", "receipt-key"), /not active/);
  assert.throws(() => validateCaseAndUnit(line, { ...caseItem, mappingPending: true }, inactiveUnit), /mapping is still pending/);
  assert.throws(() => validateCaseAndUnit(line, { ...caseItem, unitCost: 44.4 }, inactiveUnit), /case-derived unit cost/);
});


test("Nassau invoice 655277 has exact verified case-to-POS mappings", () => {
  const mappings = require("../verified-retail-case-mappings-nassau-655277.json");
  assert.equal(mappings.length, 31);
  const seen = new Set();
  for (const entry of mappings) {
    assert.ok(!seen.has(entry.caseSku), `duplicate case SKU: ${entry.caseSku}`);
    seen.add(entry.caseSku);
    assert.match(entry.caseSku, /^NASSAU-[0-9]+-(?:CS|BX)[0-9]+$/);
    assert.equal(entry.unitSku, entry.unitBarcode);
    assert.equal(entry.unitsPerCase, Number(entry.caseSku.match(/(?:CS|BX)([0-9]+)$/)[1]));
    assert.ok(entry.caseVariantId.startsWith("gid://shopify/ProductVariant/"));
    assert.ok(entry.unitVariantId.startsWith("gid://shopify/ProductVariant/"));
    const mapped = caseMapping({
      title: "Nassau item", sku: entry.caseSku,
      productCollections: ["Retail Essentials"],
    });
    assert.equal(mapped.unitVariantId, entry.unitVariantId);
    assert.doesNotThrow(() => validateCaseAndUnit(
      { ...mapped, receivedCases: 1 },
      { available: 1, unitCost: entry.expectedCaseCost, active: true },
      { available: 0, price: entry.expectedUnitPrice },
    ));
  }
});
