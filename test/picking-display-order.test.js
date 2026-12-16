const test = require('node:test');
const assert = require('node:assert/strict');
const { buildIndex } = require('../walkin-locations');
const { mealDisplayIndices } = require('../picking-display-order');

test('unmapped meals join mapped meals A–Z without moving or reindexing muffin and snack rows relative to each other', () => {
  const items = [
    { title: 'Zeus Bowl' },
    { title: 'Blueberry Buffin Muffin', productType: 'Protein Snack', productTags: ['meal'] },
    { title: 'Buff Crisp Bar', productType: 'Protein Snack' },
    { title: 'Smokey BBQ Meatloaf & Garlic Mash Bowl', productTags: ['new', 'meal'] },
    { title: 'Chimichurri Chicken & Rice Bowl', productType: 'Balanced Meal' },
    { title: 'Baja Chicken Tacos', productCollections: [{ handle: 'meals-bulk-items' }] },
  ];
  const lanes = buildIndex([{ product_name: 'Zeus Bowl', section: 'meals', code: 'M1-01' }]);
  const before = structuredClone(items);
  assert.deepEqual(mealDisplayIndices(items, lanes), [5, 4, 3, 0, 1, 2]);
  assert.deepEqual(items, before);
});
