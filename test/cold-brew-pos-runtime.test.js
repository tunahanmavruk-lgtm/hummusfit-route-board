const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const conversion = require("../essentials-pos-conversion");
const { createRequire } = require("node:module");

const sku = "8850228009345-CS24";
const line = { ...conversion.caseMapping({ sku, productTags: ["retail-essentials"] }), receivedCases: 1 };
const serverFile = require.resolve("../server.js");
const source = fs.readFileSync(serverFile, "utf8");

function isolatedStore(locationId, { wrongBarcode = false, duplicate = false } = {}) {
  const ledger = Object.create(null);
  const writes = [];
  let quantities = { case: 1, can: 0 };
  const context = vm.createContext({
    ...conversion, require: createRequire(serverFile), path: require("node:path"), PERSISTENT_DIR: require("node:os").tmpdir(),
    posReceiptInFlight: new Set(), loadPosLedger: () => ledger,
    writePosLedgerEntry: (key, entry) => { ledger[key] = { ...ledger[key], ...entry }; },
    posShopifyGraphQL: async (query, input) => {
      if (query.includes("query ExactMappedVariant")) {
        assert.equal(input.locationId, locationId);
        assert.ok([line.caseVariantId, line.unitVariantId].includes(input.id));
        const isCase = input.id === line.caseVariantId;
        const id = isCase ? "case" : "can";
        return { productVariant: {
          id: input.id, sku: isCase ? sku : line.unitSku, price: isCase ? "0.00" : "4.99",
          barcodes: { nodes: isCase ? [] : [{ value: wrongBarcode ? "0000000000000" : "8850228009345" }] },
          product: { status: "ACTIVE", tags: [] },
          inventoryItem: { id, duplicateSkuCount: duplicate ? 1 : 0, unitCost: { amount: isCase ? "72" : "0" },
            inventoryLevel: { quantities: [{ name: "available", quantity: quantities[id] }] } },
        } };
      }
      assert.match(query, /inventoryAdjustQuantities.*@idempotent/);
      for (const change of input.input.changes) {
        assert.equal(change.locationId, locationId);
        assert.equal(change.changeFromQuantity, quantities[change.inventoryItemId]);
      }
      writes.push(input);
      quantities = { case: quantities.case - 1, can: quantities.can + 24 };
      return { inventoryAdjustQuantities: { inventoryAdjustmentGroup: { id: "synthetic-confirmation" }, userErrors: [] } };
    },
  });
  vm.runInContext(source.slice(source.indexOf("async function exactInventoryItem("), source.indexOf("// In-memory cache, refreshed on demand")), context);
  return { context, writes, quantities: () => quantities };
}

test("Cold Brew confirmed cases credit 24 exact POS cans once at each store, with no live Shopify access", async () => {
  const stores = Object.keys(conversion.POS_STORE_LOCATIONS);
  assert.equal(stores.length, 14);
  for (const store of stores) {
    const location = `fake-${store}`;
    const run = isolatedStore(location);
    const first = await run.context.convertOneReceivedLine(store, "fake-order", location, line);
    assert.equal(first.status, "posted");
    assert.equal(first.units, 24);
    assert.deepEqual(run.quantities(), { case: 0, can: 24 });
    assert.deepEqual(Array.from(run.writes[0].input.changes, (change) => change.delta), [-1, 24]);
    const replay = await run.context.convertOneReceivedLine(store, "fake-order", location, line);
    assert.equal(replay.status, "already_posted");
    assert.equal(run.writes.length, 1);
  }
});

test("Cold Brew conversion stops before stock writes on wrong barcode or duplicate SKU", async () => {
  for (const options of [{ wrongBarcode: true }, { duplicate: true }]) {
    const run = isolatedStore("fake-islip", options);
    await assert.rejects(run.context.convertOneReceivedLine("Islip", "fake-order", "fake-islip", line), /exact unique SKU|barcode policy/);
    assert.equal(run.writes.length, 0);
  }
});
