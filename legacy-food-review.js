// An explicit, order-scoped post-pick manager review. Never manufacture a pre-pick snapshot.
const {lineReference,createAliasVerifier,SKU_REVIEW,safeSku,validRefs}=require('./food-order-identity');
const gid=(kind,id)=>typeof id==='string'&&new RegExp('^gid://shopify/'+kind+'/[0-9]+$').test(id);
function config(raw){
  try {const a=JSON.parse(raw||'null');return a&&gid('Order',a.orderId)&&gid('ProductVariant',a.variantId)&&gid('InventoryItem',a.inventoryItemId)&&
    typeof a.store==='string'&&safeSku(a.oldSku)&&safeSku(a.currentSku)&&a.oldSku!==a.currentSku&&Number.isSafeInteger(a.quantity)&&a.quantity>0&&
    typeof a.confirmedBy==='string'&&a.confirmedBy.trim()&&a.deliveryConfirmed===true&&a.historyReviewed===true?a:null;}catch{return null;}
}
async function review({job,orders,approval,query,hasPriorProof,verifyIdentityDestination}){
  if(!approval||job.store!==approval.store||job.orderIds.length!==1||job.orderIds[0]!==approval.orderId)return null;
  const reject=stage=>{const e=Error(SKU_REVIEW);e.legacyReviewStage=stage;throw e;};
  if(job.foodIdentityVersion||job.legacyIdentityReview||job.status!=='needs_review'||job.error!==SKU_REVIEW||job.verifiedAt||Object.keys(job.orders||{}).length)reject('saved-shipment-state');
  if(orders.length!==1||orders[0]?.id!==approval.orderId||orders[0].displayFulfillmentStatus!=='UNFULFILLED'||orders[0].fulfillments?.length!==0)reject('shopify-fulfillment-state');
  if(await hasPriorProof(approval.orderId))reject('prior-credit-or-receipt');
  const order=orders[0],line=order.lineItems?.nodes?.filter(l=>l.sku===approval.oldSku)||[];
  if(line.length!==1)reject('historical-order-SKU');
  const l=line[0],v=l.variant;
  const matched=job.items.filter(i=>i.food===true&&i.key.endsWith('::'+approval.oldSku));
  if(matched.length!==1||matched[0].ordered!==approval.quantity||matched[0].shipped!==approval.quantity||l.quantity!==approval.quantity||l.currentQuantity!==l.quantity)reject('saved-packed-quantity');
  if(v?.id!==approval.variantId||v.inventoryItem?.id!==approval.inventoryItemId)reject('variant-inventory-identity');
  if(v.sku!==approval.currentSku||v.inventoryItem?.sku!==v.sku||v.inventoryItem?.duplicateSkuCount!==0)reject('current-inventory-SKU');
  const verify=createAliasVerifier(query);
  if(!await verify(l.sku,v.id,true))reject('historical-SKU-ownership');
  if(!await verify(v.sku,v.id))reject('current-SKU-ownership');
  if(!await verifyIdentityDestination({store:job.store,line:l}))reject('destination-inventory-identity');
  const ref=lineReference(order.id,l,true);
  if(!validRefs({sku:l.sku,quantity:l.quantity},[ref]))reject('incomplete-product-identity');
  return {version:'manager-legacy-food-review-v1',reviewedAt:new Date().toISOString(),confirmedBy:approval.confirmedBy,deliveryConfirmed:true,historyReviewed:true,itemKey:matched[0].key,ref};
}
module.exports={config,review};
