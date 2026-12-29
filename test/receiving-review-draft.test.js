const test=require('node:test'),assert=require('node:assert/strict');
const {allowReviewDraft}=require('../receiving-review-draft');
const id='gid://shopify/Order/123',store='Ronkonkoma';
const args=()=>({store,source:{orderId:id},record:{orderId:id,completedAt:'2026-12-29T11:00:00Z'},
  shipment:{foodShipmentVersion:'verified-food-shipment-v1',status:'needs_review',error:'Food SKU or tracked Shopify inventory item needs review before shipment',orders:[{orderId:id,ok:false}]},
  header:'v1',env:{RECEIVING_REVIEW_DRAFT_ORDER_ID:id,RECEIVING_REVIEW_DRAFT_STORE:store}});
test('only opted-in exact saved review order receives a pending draft',()=>{
 assert.equal(allowReviewDraft(args()),true);
 for (const mutate of [a=>delete a.env.RECEIVING_REVIEW_DRAFT_ORDER_ID,a=>a.header=undefined,a=>a.store='Other',
  a=>a.source.orderId=id+',gid://shopify/Order/124',a=>a.record.orderId='gid://shopify/Order/2',
  a=>delete a.record.completedAt,a=>a.shipment.verifiedAt='2026-12-29',a=>a.shipment.status='queued',
  a=>a.shipment.error='Shopify response uncertain',a=>a.shipment.orders[0].attemptedAt='2026-12-29',
  a=>a.shipment.orders[0].ok=true]) {
  const a=args();mutate(a);assert.equal(allowReviewDraft(a),false);
 }
});
