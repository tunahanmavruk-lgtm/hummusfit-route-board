const test=require('node:test'),assert=require('node:assert/strict');
const {mergeRecentCompletedOrders}=require('../order-lifecycle');
const now=Date.parse('2026-12-05T15:00:00Z'),meta=new Map([['ronkonkoma',{isB2B:false}]]);
const archive={orderId:'gid://shopify/Order/1,gid://shopify/Order/2',orderName:'#1, #2',
 createdAt:'2026-12-04T21:00:00Z',completedAt:'2026-12-05T14:56:00Z',fulfilledAt:'2026-12-05T14:57:00Z',
 shopifyFulfilled:true,lineItems:[{title:'Packed food',quantity:4}],orders:[{id:'gid://shopify/Order/1'},{id:'gid://shopify/Order/2'}]};
test('lagging Shopify subsets retain the verified completed batch without mutating either source',()=>{
 for(const orderId of ['gid://shopify/Order/1','gid://shopify/Order/2',archive.orderId]){
  const active={orderId,orderName:'Search result',lineItems:[{title:'Partial search view',quantity:1}]};
  const before=JSON.stringify([active,archive]);
  const r=mergeRecentCompletedOrders({ronkonkoma:active},{ronkonkoma:archive},meta,now).ronkonkoma;
  assert.equal(r.orderId,archive.orderId);assert.equal(r.retainedAfterFulfillment,true);
  assert.equal(r.lineItems,archive.lineItems);assert.equal(JSON.stringify([active,archive]),before);
 }
});
test('new orders, unverified snapshots, expired snapshots and malformed identities never inherit a completed batch',()=>{
 for(const orderId of ['gid://shopify/Order/3','gid://shopify/Order/2,gid://shopify/Order/3','', '#1']){
  const active={orderId};assert.equal(mergeRecentCompletedOrders({ronkonkoma:active},{ronkonkoma:archive},meta,now).ronkonkoma,active);
 }
 for(const saved of [{...archive,shopifyFulfilled:false},{...archive,completedAt:null}]){
  const active={orderId:'gid://shopify/Order/2'};assert.equal(mergeRecentCompletedOrders({ronkonkoma:active},{ronkonkoma:saved},meta,now).ronkonkoma,active);
 }
 const active={orderId:'gid://shopify/Order/2'};
 assert.equal(mergeRecentCompletedOrders({ronkonkoma:active},{ronkonkoma:archive},meta,Date.parse('2026-12-06T19:00:00Z')).ronkonkoma,active);
});
