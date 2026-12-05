const test=require('node:test'),assert=require('node:assert/strict');
const {deliveryDate,selectReceivingDelivery}=require('../receiving-selection');
const now=new Date('2026-10-27T14:00:00Z');
function archived(createdAt='2026-10-26T20:00:00Z'){return {orderId:'gid://shopify/Order/1',orderName:'#1',createdAt,completedAt:'2026-10-27T01:00:00Z',lineItems:[{title:'Food',sku:'FOOD',quantity:2}]};}
const select=opts=>selectReceivingDelivery({localStore:true,now,...opts});
test('completed morning/afternoon combined batches use their actual next-day delivery cycle',()=>{
 const source={...archived('2026-12-04T15:21:27Z'),orderId:'gid://shopify/Order/1,gid://shopify/Order/2',completedAt:'2026-12-04T22:40:34Z',
  orders:[{id:'gid://shopify/Order/1',createdAt:'2026-12-04T15:21:27Z'},{id:'gid://shopify/Order/2',createdAt:'2026-12-04T20:54:20Z'}]};
 const before=JSON.stringify(source),morning=new Date('2026-12-05T15:00:00Z');
 assert.equal(deliveryDate(source),'2026-12-05');
 assert.equal(select({archive:source,now:morning}).source,source);
 const live={...source};delete live.completedAt;
 assert.equal(select({order:live,liveRecord:source,separationEnabled:true,now:morning}).source,live);
 assert.equal(deliveryDate(live,source),'2026-12-05');
 assert.equal(select({archive:source,now:new Date('2026-12-06T15:00:00Z')}),null);
 for(const mutate of [s=>s.completedAt=null,s=>s.completedAt='2026-12-04T19:00:00Z',s=>s.orders[0].id='gid://shopify/Order/9',s=>s.orders[0].createdAt='2026-12-02T20:00:00Z']){
  const invalid=structuredClone(source);mutate(invalid);assert.equal(deliveryDate(invalid),null);
 }
 assert.equal(JSON.stringify(source),before);
});
test('Thanksgiving-delayed Wednesday orders remain receivable throughout Friday only',()=>{
 for(const createdAt of ['2026-11-25T15:00:00Z','2026-11-25T21:00:00Z','2026-11-26T15:00:00Z']){
  const archive=archived(createdAt),before=JSON.stringify(archive);
  assert.equal(deliveryDate(archive),'2026-11-27');
  for(const value of ['2026-11-27T15:00:00Z','2026-11-28T04:59:00Z']){
   assert.equal(select({archive,now:new Date(value)}).source,archive);
   assert.equal(select({order:archive,liveRecord:archive,separationEnabled:true,now:new Date(value)}).source,archive);
  }
  assert.equal(select({archive,now:new Date('2026-11-26T15:00:00Z')}),null);
  assert.equal(select({archive,now:new Date('2026-11-28T05:00:00Z')}),null);
  assert.equal(JSON.stringify(archive),before);
 }
 assert.equal(deliveryDate(archived('2026-11-24T21:00:00Z')),'2026-11-25');
 assert.equal(deliveryDate(archived('2026-11-27T21:00:00Z')),'2026-11-28');
 assert.equal(deliveryDate({orders:[{createdAt:'2026-11-25T21:00:00Z'},{createdAt:'2026-11-26T21:00:00Z'}]}),'2026-11-27');
});
test('overnight picking remains the current delivery all day, including after board cutoff',()=>{
 const archive=archived();assert.equal(deliveryDate(archive),'2026-10-27');
 assert.equal(select({archive}).source,archive);
 assert.equal(select({archive,now:new Date('2026-10-27T23:00:00Z')}).source,archive);
});
test('old archive cannot masquerade as today when no new pick has completed',()=>{
 assert.equal(select({archive:archived('2026-10-25T20:00:00Z')}),null);
 const order={...archived(),orderId:'gid://shopify/Order/2'};
 assert.equal(select({archive:archived('2026-10-25T20:00:00Z'),order,liveRecord:{orderId:order.orderId}}),null);
});
test('mismatched live picking never supplies another orders lines or identity',()=>{
 const order={...archived(),orderId:'gid://shopify/Order/2'},liveRecord=archived();
 assert.equal(select({order,liveRecord,archive:archived('2026-10-25T20:00:00Z')}),null);
});
test('tomorrows new order does not displace todays completed delivery',()=>{
 const archive=archived(),order=archived('2026-10-27T20:00:00Z');order.orderId='gid://shopify/Order/2';
 assert.equal(select({archive,order}).source,archive);
});
test('B2B still uses its completed archive without local daily expiry',()=>{
 const archive=archived('2026-10-22T20:00:00Z');assert.equal(select({archive,localStore:false}).source,archive);
});
test('delivery date follows Eastern calendar across DST and rejects mixed daily order sets',()=>{
 assert.equal(deliveryDate(archived('2026-10-31T22:00:00Z')),'2026-11-01');
 assert.equal(deliveryDate(archived('2026-11-01T22:00:00Z')),'2026-11-02');
 assert.equal(deliveryDate({orders:[{createdAt:'2026-10-26T20:00:00Z'},{createdAt:'2026-10-27T20:00:00Z'}]}),null);
});

test('food completion alone cannot expose unconfirmed Essentials as zero received',()=>{
 const order=archived();order.lineItems.push({title:'Drink case',sku:'CASE-X',quantity:1,productTags:['Retail Essentials']});
 const liveRecord={orderId:order.orderId,completedAt:'2026-10-27T01:00:00Z'};
 assert.equal(select({order,liveRecord,separationEnabled:true}),null);
 assert.equal(select({order,liveRecord,separationEnabled:true,essentialsRecord:{orderId:'gid://shopify/Order/999',completedAt:'2026-10-27T02:00:00Z'}}),null);
 const essentialsRecord={orderId:order.orderId,completedAt:'2026-10-27T02:00:00Z'};
 assert.equal(select({order,liveRecord,essentialsRecord,separationEnabled:true}).source,order);
});
