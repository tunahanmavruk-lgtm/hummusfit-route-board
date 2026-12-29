// Historical order SKU is a display/count/ledger key, not an inventory ID.
// Only new picking records capture this immutable Shopify line relationship.
const {catalogSearches,exactCatalogMatch}=require('./receiving-barcode-catalog');
const VERSION='food-variant-inventory-v1';
const SKU_REVIEW='Food SKU or tracked Shopify inventory item needs review before shipment';
const gid=(kind,id)=>typeof id==='string'&&new RegExp('^gid://shopify/'+kind+'/[0-9]+$').test(id);
const safeSku=sku=>typeof sku==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(sku);
const keyFor=item=>item.title+'::'+(item.sku||'');
function lineReference(orderId,line,aliasSafe=false) {
 const v=line.variant;
 return {orderId,lineId:line.id,quantity:line.quantity,sku:line.sku,
  variantId:v?.id,inventoryItemId:v?.inventoryItem?.id,tracked:v?.inventoryItem?.tracked===true,
  currentSku:v?.sku||'',currentBarcode:v?.barcode||'',active:v?.product?.status==='ACTIVE',aliasSafe:aliasSafe===true};
}
function validRef(r) {
 return !!r&&gid('Order',r.orderId)&&gid('LineItem',r.lineId)&&gid('ProductVariant',r.variantId)&&
   gid('InventoryItem',r.inventoryItemId)&&safeSku(r.sku)&&Number.isSafeInteger(r.quantity)&&r.quantity>0&&r.tracked&&r.active;
}
function validRefs(item,refs) {
 return Array.isArray(refs)&&refs.length>0&&refs.every(r=>validRef(r)&&r.sku===item.sku)&&
   new Set(refs.map(r=>r.lineId)).size===refs.length&&
   new Set(refs.map(r=>r.variantId+'|'+r.inventoryItemId)).size===1&&
   refs.reduce((n,r)=>n+r.quantity,0)===item.quantity;
}
function captureFoodIdentity(record,order) {
 if(order.isB2B||order.foodIdentityVersion!==VERSION||record.completedAt) return;
 // Never retrofit an existing non-empty picking record. It has no proof
 // that this identity was present when the physical count was taken.
 const untouched=key=>!['itemStatus','itemScannedCount','itemPickedQty','itemCrateNumber'].some(
   field=>Object.hasOwn(record[field]||{},key));
 if(!record.foodIdentityVersion) {
   if(record.startedAt||['itemStatus','itemScannedCount','itemPickedQty','itemCrateNumber'].some(f=>Object.keys(record[f]||{}).length))return;
   record.foodIdentityVersion=VERSION;record.foodIdentityRefs={};
 }
 if(record.foodIdentityVersion!==VERSION)return;
 for(const item of order.lineItems||[]) {
   const key=keyFor(item);
   if(untouched(key)&&validRefs(item,item.foodIdentityRefs)) {
     record.foodIdentityRefs[key]=structuredClone(item.foodIdentityRefs);
   }
 }
}
function exactRef(ref,order,line){
 return validRef(ref)&&ref.orderId===order.id&&ref.lineId===line.id&&ref.quantity===line.quantity&&
   ref.sku===line.sku&&ref.variantId===line.variant?.id&&ref.inventoryItemId===line.variant?.inventoryItem?.id;
}
function savedLine(job,order,line) {
 if(!job?.orderIds?.includes(order.id)) return null;
 if(job.foodIdentityVersion!==VERSION){
   const review=job.legacyIdentityReview;
   if(job.foodIdentityVersion||job.orderIds.length!==1||review?.version!=='manager-legacy-food-review-v1'||!review.confirmedBy||
      review.deliveryConfirmed!==true||review.historyReviewed!==true||!Number.isFinite(Date.parse(review.reviewedAt)))return null;
   const items=job.items.filter(i=>i.food===true&&i.key===review.itemKey&&i.key.endsWith('::'+line.sku));
   if(items.length!==1||items[0].ordered!==line.quantity||items[0].shipped!==line.quantity||!exactRef(review.ref,order,line))return null;
   return {item:items[0],ref:review.ref};
 }
 const matches=(job.items||[]).filter(i=>i.food===true&&i.identityRefs?.some(r=>r.lineId===line.id));
 if(matches.length!==1) return null;
 const item=matches[0],refs=item.identityRefs;
 if(!item.key?.endsWith('::'+line.sku)||refs.some(r=>r.sku!==line.sku))return null;
 if(!Array.isArray(refs)||!refs.every(validRef)||new Set(refs.map(r=>r.lineId)).size!==refs.length||
    new Set(refs.map(r=>r.variantId+'|'+r.inventoryItemId)).size!==1||
    refs.reduce((sum,r)=>sum+r.quantity,0)!==item.ordered)return null;
 const ref=refs.find(r=>exactRef(r,order,line));
 return ref?{item,ref}:null;
}
// Fresh Shopify native line and variant must agree about current identity;
// this doesn't authorize a title/SKU lookup or any historical ledger replay.
function currentSkuForDrift(job,order,line,variant=line.variant) {
 const proof=savedLine(job,order,line);
 if(job?.legacyIdentityReview&&variant?.sku!==job.legacyIdentityReview.ref?.currentSku)return null;
 if((job?.identityWritesApproved!==true&&!job?.legacyIdentityReview)||!proof||!proof.ref.aliasSafe||!safeSku(variant?.sku)||variant.sku===line.sku||
    variant.id!==proof.ref.variantId||variant.inventoryItem?.id!==proof.ref.inventoryItemId||
    variant.inventoryItem?.tracked!==true||variant.inventoryItem?.sku!==variant.sku||
    variant.product?.status!=='ACTIVE'||!Array.isArray(variant.product.tags)||
    [...variant.product.tags,variant.product.productType||''].some(t=>/essentials|pos.sell.unit/i.test(t))||variant.inventoryItem?.duplicateSkuCount!==0||
    order.fulfillments?.some(f=>f.status==='CANCELLED'))return null;
 return variant.sku;
}
// Per-refresh memo only. Inspect every exact representation of a historical
// barcode/SKU; a reused code, pagination, incomplete data or failure is held.
function createAliasVerifier(query) {
 const lookups=new Map();
 return async function verify(code,variantId,allowUnassigned=false){
   const searches=catalogSearches(code);
   if(!searches.length||!gid('ProductVariant',variantId))return false;
   if(!lookups.has(code))lookups.set(code,(async()=>{
     try{
       const data=await query(`query FoodBarcodeIdentity($search:String!){productVariants(first:50,query:$search){
         nodes{id sku barcode barcodes(first:20){nodes{value} pageInfo{hasNextPage}}} pageInfo{hasNextPage}
       }}`,{search:searches.join(' OR ')});
       const result=data.productVariants;
       if(!Array.isArray(result?.nodes)||result.pageInfo?.hasNextPage!==false||
          result.nodes.some(v=>!gid('ProductVariant',v.id)||!Array.isArray(v.barcodes?.nodes)||v.barcodes.pageInfo?.hasNextPage!==false))return {status:'unknown'};
       return exactCatalogMatch(code,result.nodes);
     }catch{return {status:'unknown'};}
   })());
   const result=await lookups.get(code);
   return result.status==='matched'?result.variant.id===variantId:allowUnassigned&&result.status==='unmatched';
 };
}
function preflight(items) {
 return (items||[]).flatMap(item=>{
   const refs=item.foodIdentityRefs;
   if(!Array.isArray(refs)||!refs.length)return [];
   if(!validRefs(item,refs))return [{title:item.title,reason:'Food product identity needs review'}];
   if(refs.some(r=>r.currentSku!==r.sku))return [{title:item.title,reason:refs.every(r=>r.aliasSafe)?'SKU changed; exact product identity will be checked before shipping':'SKU changed; old barcode ownership needs logistics review'}];
   return [];
 });
}
// The order credential can read native variant/item identity but not the
// duplicateSkuCount field (read_inventory). Read that separately using the
// already-provisioned POS inventory reader, and only when both IDs agree.
const DUPLICATE_QUERY=`query FoodIdentityDuplicateCount($id:ID!){productVariant(id:$id){id sku inventoryItem{id sku tracked duplicateSkuCount}}}`;
async function hydrateDriftInventory(order, inventoryQuery){
 if(!inventoryQuery||!Array.isArray(order?.lineItems?.nodes))return order;
 const cache=new Map();
 for(const line of order.lineItems.nodes){
   const v=line.variant,item=v?.inventoryItem;
   if(!v?.sku||v.sku===line.sku||!item)continue;
   delete item.duplicateSkuCount;
   if(!gid('ProductVariant',v.id)||!gid('InventoryItem',item.id)||item.tracked!==true||item.sku!==v.sku)continue;
   if(!cache.has(v.id))cache.set(v.id,(async()=>{try{return (await inventoryQuery(DUPLICATE_QUERY,{id:v.id})).productVariant;}catch{return null;}})());
   const fresh=await cache.get(v.id),stock=fresh?.inventoryItem;
   if(fresh?.id===v.id&&fresh.sku===v.sku&&stock?.id===item.id&&stock.sku===item.sku&&stock.tracked===true&&Number.isSafeInteger(stock.duplicateSkuCount)&&stock.duplicateSkuCount>=0)item.duplicateSkuCount=stock.duplicateSkuCount;
 }
 return order;
}
module.exports={DUPLICATE_QUERY,hydrateDriftInventory,VERSION,SKU_REVIEW,lineReference,validRefs,captureFoodIdentity,savedLine,currentSkuForDrift,createAliasVerifier,preflight,safeSku};
