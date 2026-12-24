const test = require('node:test');
const assert = require('node:assert/strict');
const {fullPickConfirmed} = require('../picking-workflow');

const source = {lineItems:[
  {title:'Brookfield Steakhouse Rice Bowl',sku:'641837885042',quantity:4},
  {title:'Retail case',sku:'CASE',quantity:2,productTags:['Retail Essentials']},
]};
const read = (values,item) => values?.[item.title+'::'+item.sku];
const food = count => ({itemStatus:{'Brookfield Steakhouse Rice Bowl::641837885042':count===4?'picked':'missing'},
  itemScannedCount:{'Brookfield Steakhouse Rice Bowl::641837885042':count}});
const cases = {itemStatus:{'Retail case::CASE':'picked'},itemScannedCount:{'Retail case::CASE':2}};

test('out-of-state full-order fulfillment requires exact packed counts in both workflows',()=>{
  assert.equal(fullPickConfirmed(source,food(4),cases,true,read),true);
  assert.equal(fullPickConfirmed(source,food(0),cases,true,read),false);
  assert.equal(fullPickConfirmed(source,food(4),{...cases,itemScannedCount:{'Retail case::CASE':1}},true,read),false);
});

test('missing scan proof blocks an out-of-state full fulfillment',()=>{
  assert.equal(fullPickConfirmed(source,{...food(4),itemScannedCount:{}},cases,true,read),false);
  assert.equal(fullPickConfirmed({lineItems:[]},food(4),cases,true,read),false);
});
