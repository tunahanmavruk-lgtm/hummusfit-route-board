const { findLocation } = require('./walkin-locations');
const { essentialsTypeFor } = require('./essentials-shadow');

const mealNames = new Set(['meal','meals','balanced meal','balanced meals','prepared meal','prepared meals','breakfast meal','breakfast meals','meal prep','meals bulk items']);
const nonMeal = /\b(?:muffins?|snacks?|bakery|overnight oats|buff crisp bars?|protein bars?)\b/i;
const alphabet = new Intl.Collator('en-US', { sensitivity: 'base', numeric: true });
const normalize = value => String(value || '').toLowerCase().replace(/[^a-z\d]+/g, ' ').trim();

function isMeal(item, laneIndex) {
  const type = normalize(item.productType);
  const tags = (item.productTags || []).map(normalize);
  const collections = (item.productCollections || []).flatMap(collection =>
    typeof collection === 'string' ? [collection] : [collection?.title, collection?.handle]
  ).map(normalize);
  const location = findLocation(laneIndex, item.title);
  if (essentialsTypeFor(item) || location?.zone === 'bakery' ||
      nonMeal.test(item.title) || nonMeal.test(type) ||
      tags.some(tag => nonMeal.test(tag))) return false;
  return location?.zone === 'meals' || [type, ...tags, ...collections].some(name => mealNames.has(name));
}

// Return original row indices, not a reordered lineItems array. Scans, taps,
// historical status and partial quantities all keep using the server index.
function mealDisplayIndices(items, laneIndex) {
  const meals = [];
  const other = [];
  items.forEach((item, index) => (isMeal(item, laneIndex) ? meals : other).push(index));
  meals.sort((a, b) => alphabet.compare(items[a].title, items[b].title) || a - b);
  return meals.concat(other);
}

module.exports = { mealDisplayIndices };
