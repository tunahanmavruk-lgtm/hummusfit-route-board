const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const identity=require('../food-order-identity');
const {createCompletionFulfillment,ORDER_QUERY,CREATE_MUTATION}=require('../completion-fulfillment');
const {createAutomaticReceiving,RELEASE}=require('../automatic-receiving');
const {POS_STORE_LOCATIONS}=require('../essentials-pos-conversion');
const {storePolicy}=require('../store-fulfillment-policy');
const {allowReviewDraft}=require('../receiving-review-draft');
const gid=(type,id)=>`gid://shopify/${type}/${id}`,orderId=gid('Order',100),lineId=gid('LineItem',200),
 variantId=gid('ProductVariant',300),inventoryId=gid('InventoryItem',400),warehouse=gid('Location',103133642999);
const oldSku='OLD-FOOD',newSku='NEW-FOOD',title='Synthetic food',key=title+'::'+oldSku;
function setup(t,{store='Islip',approve=true,received=8,packed=9,mutate=()=>{},legacy=false,locationReady=true,priorCredit=false,legacyApproval=null,aliasConflict=false,priorReceipt=false,separateAlias=false,scopeSplit=false}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'food-identity-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const locationId=storePolicy(store).locationId,product={status:'ACTIVE',tags:[],collections:{nodes:[],pageInfo:{hasNextPage:false}}},
  variant={id:variantId,sku:newSku,barcode:'123456789012',product,inventoryItem:{id:inventoryId,sku:newSku,tracked:true,duplicateSkuCount:0}};
 const line={id:lineId,title,sku:oldSku,quantity:10,currentQuantity:10,variant};
 const order={id:orderId,name:'#100',createdAt:'2026-11-13T17:00:00Z',cancelledAt:null,customer:{tags:[POS_STORE_LOCATIONS[store]]},tags:[],
  displayFulfillmentStatus:'UNFULFILLED',lineItems:{nodes:[line],pageInfo:{hasNextPage:false}},fulfillments:[],
  fulfillmentOrders:{nodes:[{id:gid('FulfillmentOrder',500),status:'OPEN',assignedLocation:{location:{id:warehouse}},
   lineItems:{nodes:[{id:gid('FulfillmentOrderLineItem',600),lineItem:{id:lineId},remainingQuantity:10}],pageInfo:{hasNextPage:false}}}],pageInfo:{hasNextPage:false}}};
 const ref=identity.lineReference(orderId,line,true);
 const item={title,sku:oldSku,quantity:10,foodIdentityRefs:[ref]};
 const source={orderId,foodIdentityVersion:identity.VERSION,orders:[{id:orderId}],lineItems:[item]};
 const record={itemStatus:{},itemPickedQty:{},itemScannedCount:{}};
 identity.captureFoodIdentity(record,source);
 mutate({order,line,variant,source,record,item,ref});
 const calls=[],adjustments=[],groups=new Map(),fulfillmentId=gid('Fulfillment',700);
 const query=async(document,vars)=>{
   if(document===ORDER_QUERY){const snapshot=structuredClone(order);if(scopeSplit)delete snapshot.lineItems.nodes[0].variant.inventoryItem.duplicateSkuCount;return{order:snapshot};}
   if(document.includes('FoodBarcodeIdentity')&&separateAlias)throw Error('The order credential cannot read catalog aliases');
   if(document.includes('FoodBarcodeIdentity'))return {productVariants:{nodes:aliasConflict?[{id:gid('ProductVariant',999),sku:oldSku,barcode:oldSku,barcodes:{nodes:[],pageInfo:{hasNextPage:false}}}]:[{...variant,barcodes:{nodes:[],pageInfo:{hasNextPage:false}}}],pageInfo:{hasNextPage:false}}};
   assert.equal(document,CREATE_MUTATION);
   calls.push(vars);
   const saved=Object.values(JSON.parse(fs.readFileSync(path.join(dir,'completion-fulfillments-v1.json'))))[0];
   assert.ok(saved.orders[orderId].attemptedAt);
   const quantity=vars.fulfillment.lineItemsByFulfillmentOrder[0].fulfillmentOrderLineItems[0].quantity;
   order.fulfillments.push({id:fulfillmentId,status:'SUCCESS',createdAt:'2026-11-14T11:00:00Z',location:{id:warehouse},
     fulfillmentLineItems:{nodes:[{quantity,lineItem:{id:lineId}}],pageInfo:{hasNextPage:false}}});
   order.displayFulfillmentStatus=quantity===10?'FULFILLED':'PARTIALLY_FULFILLED';
   return{fulfillmentCreate:{fulfillment:{id:fulfillmentId,status:'SUCCESS'},userErrors:[]}};
 };
 if(priorCredit)fs.writeFileSync(path.join(dir,'store-flow-credit-proofs.json'),JSON.stringify({legacy:{orderId,lineItemId:lineId}}));
 if(priorReceipt)fs.writeFileSync(path.join(dir,'automatic-receiving-v1.json'),JSON.stringify({prior:{orderId,sku:oldSku}}));
 const scopedInventory=scopeSplit?async(q,vars)=>{assert.equal(q,identity.DUPLICATE_QUERY);assert.equal(vars.id,variantId);return {productVariant:structuredClone(variant)};}:null;
 const service=createCompletionFulfillment({dir,query,identityWritesEnabled:approve,verifyIdentityDestination:async()=>locationReady,legacyApproval,identityInventoryQuery:scopedInventory,...(separateAlias?{legacyAliasQuery:async()=>({productVariants:{nodes:[{...variant,barcodes:{nodes:[],pageInfo:{hasNextPage:false}}}],pageInfo:{hasNextPage:false}}})}:{})});
 const jobKey=service.enqueue({store,source:legacy?{...source,foodIdentityVersion:undefined}:source,
   foodIdentityRecord:record,foodLines:[{key,ordered:10,shipped:packed,food:true}],caseLines:[],confirmedBy:'Test picker'});
 const findFoodShipment=()=>service.read()[jobKey];
 const receipt={id:store+'-test',store,orderId,orderName:'#100',submittedAt:new Date(Date.now()+1000).toISOString(),foodShipmentKey:jobKey,
   automation:{version:RELEASE},items:[{title,sku:oldSku,orderedQty:10,expectedFromPicking:packed,actuallyReceived:received,
       orderDiff:received-10,receivingCategory:'food',foodIdentityReview:true}],extraItems:[]};
 let available=100;
 const invQuery=async(document,vars)=>{
   if(document.includes('HuntingtonCreditStock'))return{inventoryItem:{id:inventoryId,sku:newSku,tracked:true,inventoryLevel:{quantities:[{name:'available',quantity:available}]}}};
   if(document.includes('AutomaticReceiptVariant'))return{productVariant:{...variant,inventoryItem:{...variant.inventoryItem,inventoryLevel:{quantities:[{name:'available',quantity:available}]}}}};
   if(document.includes('AutomaticReceiptGroup'))return{node:groups.get(vars.id)};
   assert.match(document,/AutomaticReceiptCorrection/);
   assert.equal(vars.input.changes.length,1);const c=vars.input.changes[0];assert.equal(c.inventoryItemId,inventoryId);assert.equal(c.locationId,locationId);
   const id=gid('InventoryAdjustmentGroup',800+groups.size);
   const group={id,createdAt:receipt.submittedAt,referenceDocumentUri:vars.input.referenceDocumentUri,
      changes:[{name:'available',item:{id:inventoryId,sku:newSku},location:{id:locationId},delta:c.delta}]};
   groups.set(id,group);adjustments.push(c.delta);available+=c.delta;
   return{inventoryAdjustQuantities:{inventoryAdjustmentGroup:{id},userErrors:[]}};
 };
 const makeReceiving=()=>createAutomaticReceiving({dir,orderQuery:async()=>{const snapshot=scopeSplit?structuredClone(order):order;if(scopeSplit)delete snapshot.lineItems.nodes[0].variant.inventoryItem.duplicateSkuCount;return {order:snapshot};},inventoryQuery:invQuery,identityInventoryQuery:scopedInventory,
   exactLocation:async()=>locationId,findFoodShipment,now:()=>Date.parse(receipt.submittedAt)+60000});
 return{dir,service,jobKey,order,line,record,source,calls,adjustments,receipt,makeReceiving,findFoodShipment,fulfillmentId};
}
test('captures before picking and never blesses an old completed or already touched record',()=>{
 const line={id:lineId,sku:oldSku,quantity:2,variant:{id:variantId,sku:newSku,
   inventoryItem:{id:inventoryId,tracked:true},product:{status:'ACTIVE'}}};
 const ref=identity.lineReference(orderId,line,true),item={title,sku:oldSku,quantity:2,foodIdentityRefs:[ref]};
 const order={foodIdentityVersion:identity.VERSION,lineItems:[item]},record={itemStatus:{}};
 identity.captureFoodIdentity(record,order);assert.deepEqual(record.foodIdentityRefs[key],[ref]);
 record.itemStatus[key]='picked';ref.variantId=gid('ProductVariant',999);
 identity.captureFoodIdentity(record,order);assert.equal(record.foodIdentityRefs[key][0].variantId,variantId);
 for(const old of [{completedAt:'done'},{startedAt:'started'},{itemStatus:{[key]:'picked'}},{itemScannedCount:{[key]:1}}]){
  identity.captureFoodIdentity(old,order);assert.equal(old.foodIdentityVersion,undefined);
 }
});
test('new captured drift works once end to end at every local store; no SKU rewriting or duplicate posting',async t=>{
 for(const store of Object.keys(POS_STORE_LOCATIONS)){
  const f=setup(t,{store});
  const shipment=await f.service.run(f.jobKey);
  assert.equal(shipment.status,'fulfilled_with_backorder',store);assert.deepEqual(shipment.identityReviewKeys,[key]);assert.equal(f.calls.length,1);
  // A read-only proof must not post a missing credit.
  await assert.rejects(f.makeReceiving().readFoodProof(f.receipt,oldSku,orderId,null),/Waiting for verified shipment credit/);
  assert.deepEqual(f.adjustments,[]);
  const result=(await f.makeReceiving().reconcile(f.receipt,true)).results[0];
  assert.equal(result.status,'posted',result.error);assert.deepEqual(f.adjustments,[9,-1]);
  const proof=await f.makeReceiving().readFoodProof(f.receipt,oldSku,orderId,result.adjustmentId);
  assert.equal(proof.basis.currentSku,newSku);assert.equal(proof.basis.credited,9);assert.equal(proof.basis.delta,-1);
  await f.makeReceiving().reconcile(f.receipt,true);await f.service.run(f.jobKey);
  assert.equal(f.calls.length,1);assert.deepEqual(f.adjustments,[9,-1]);assert.equal(f.order.lineItems.nodes[0].sku,oldSku);
 }
});
test('late Flow callback and matching physical counts share the same immutable stock key',async t=>{
 const f=setup(t,{packed:10,received:10});
 await f.service.run(f.jobKey);
 const body={mode:'store_fulfillment_v1',store:'Islip',orderId,fulfillmentId:f.fulfillmentId,lineItemId:lineId};
 await f.makeReceiving().flowProof(body);
 const result=(await f.makeReceiving().reconcile(f.receipt,true)).results[0];
 assert.equal(result.status,'matched');await f.makeReceiving().flowProof(body);
 assert.deepEqual(f.adjustments,[10]);
 const proof=await f.makeReceiving().readFoodProof(f.receipt,oldSku,orderId,null);
 assert.equal(proof.basis.delta,0);assert.equal(proof.basis.credited,10);
});
test('drift rejects legacy job, disabled policy, ambiguous/reused code, changed variant/item, untracked and cancelled history',async t=>{
 const negatives=[{approve:false},{legacy:true},{locationReady:false},{priorCredit:true},
  {mutate:({record})=>{record.foodIdentityRefs[key][0].aliasSafe=false;}},
  {mutate:({line})=>{line.variant.id=gid('ProductVariant',999);}},
  {mutate:({line})=>{line.variant.inventoryItem.id=gid('InventoryItem',999);}},
  {mutate:({line})=>{line.variant.inventoryItem.tracked=false;}},
  {mutate:({line})=>{line.variant.inventoryItem.duplicateSkuCount=1;}},
  {mutate:({line})=>{line.variant.inventoryItem.sku='DIFFERENT';}},
  {mutate:({line})=>{line.variant.product.status='ARCHIVED';}},
  {mutate:({order})=>{order.fulfillments.push({id:gid('Fulfillment',777),status:'CANCELLED',location:{id:warehouse},
    fulfillmentLineItems:{nodes:[{quantity:10,lineItem:{id:lineId}}],pageInfo:{hasNextPage:false}}});}}];
 for(const opts of negatives){const f=setup(t,opts);assert.equal((await f.service.run(f.jobKey)).status,'needs_review');assert.equal(f.calls.length,0);assert.equal(f.adjustments.length,0);}
});
test('new review permits only exact same-store fully saved order set without any shipment attempt',()=>{
 const other=gid('Order',101),ids=[orderId,other],source={orderId:ids.join(',')},record={...source,completedAt:'done'},
  shipment={foodIdentityVersion:identity.VERSION,foodShipmentVersion:'verified-food-shipment-v1',store:'Islip',status:'needs_review',
   error:identity.SKU_REVIEW,orders:ids.map(orderId=>({orderId,ok:false}))};
 const args={store:'Islip',source,record,shipment,header:'v1',env:{FOOD_IDENTITY_REVIEW_DRAFTS_ENABLED:'true'}};
 assert.equal(allowReviewDraft(args),true);
 for(const change of [a=>delete a.env.FOOD_IDENTITY_REVIEW_DRAFTS_ENABLED,a=>a.store='Other',a=>a.header='',a=>a.shipment.foodIdentityVersion=null,a=>a.shipment.orders[0].attemptedAt='done',a=>a.shipment.orders[1].orderId=orderId,a=>a.record.orderId=orderId,a=>a.shipment.verifiedAt='done']){
  const next=structuredClone(args);change(next);assert.equal(allowReviewDraft(next),false);
 }
});

test('old and current code ownership verifies exact catalog identity and rejects ambiguity or missing proof',async()=>{
 const a={id:variantId,sku:newSku,barcode:'123456789012',barcodes:{nodes:[{value:'123456789012'}],pageInfo:{hasNextPage:false}}};
 const result=nodes=>({productVariants:{nodes,pageInfo:{hasNextPage:false}}});
 let calls=0;
 const verify=identity.createAliasVerifier(async(_q,params)=>{calls++;assert.match(params.search,/barcode:.* OR sku:/);return result([a]);});
 assert.equal(await verify('123456789012',variantId),true);
 assert.equal(await verify('123456789012',gid('ProductVariant',999)),false);
 assert.equal(calls,1);
 assert.equal(await verify(oldSku,variantId,true),true);
 assert.equal(await verify(oldSku,variantId,false),false);
 const competing={...a,id:gid('ProductVariant',999),sku:oldSku,barcode:oldSku};
 assert.equal(await identity.createAliasVerifier(async()=>result([a,competing]))(oldSku,variantId,true),false);
 for(const data of [{productVariants:{nodes:[],pageInfo:{hasNextPage:true}}},{productVariants:{nodes:[]}},
   result([{...a,barcodes:{nodes:[]}}])]){
  assert.equal(await identity.createAliasVerifier(async()=>data)(oldSku,variantId,true),false);
 }
 assert.equal(await identity.createAliasVerifier(async()=>{throw Error('offline')})(oldSku,variantId,true),false);
});
const legacyApproval={store:'Islip',orderId,oldSku,currentSku:newSku,variantId,inventoryItemId:inventoryId,quantity:10,deliveryConfirmed:true,historyReviewed:true,confirmedBy:'Synthetic manager'};
test('explicit legacy review requires an existing review lock, exact one shipment and new audit evidence; verified receipt uses same original keys',async t=>{
 const f=setup(t,{legacy:true,legacyApproval,packed:10,received:10,separateAlias:true,scopeSplit:true});
 // Initial legacy job already experienced a review; no approval may turn a queued job into a reviewed one.
 const ledger=path.join(f.dir,'completion-fulfillments-v1.json');const all=JSON.parse(fs.readFileSync(ledger));
 all[f.jobKey].status='needs_review';all[f.jobKey].error=identity.SKU_REVIEW;fs.writeFileSync(ledger,JSON.stringify(all));
 const shipment=await f.service.run(f.jobKey);assert.equal(shipment.status,'fulfilled',shipment.error);assert.equal(f.calls.length,1);
 const job=f.findFoodShipment();assert.equal(job.foodIdentityVersion,undefined);assert.equal(job.legacyIdentityReview.version,'manager-legacy-food-review-v1');
 assert.equal(job.items[0].identityRefs,undefined);assert.equal(job.legacyIdentityReview.ref.currentSku,newSku);
 await assert.rejects(f.makeReceiving().readFoodProof(f.receipt,oldSku,orderId,null),/Waiting for verified shipment credit/);
 const result=(await f.makeReceiving().reconcile(f.receipt,true)).results[0];assert.equal(result.status,'matched',result.error);assert.deepEqual(f.adjustments,[10]);
 await f.service.run(f.jobKey);await f.makeReceiving().reconcile(f.receipt,true);assert.equal(f.calls.length,1);assert.deepEqual(f.adjustments,[10]);
});
test('legacy approval refuses wrong order, store, quantity or variant, prior attempt, fulfillment, credit, receipt, alias conflict or unverified destination',async t=>{
 const negatives=[{legacyApproval:{...legacyApproval,store:'Other'}},{legacyApproval:{...legacyApproval,orderId:gid('Order',999)}},
 {legacyApproval:{...legacyApproval,quantity:11}},{legacyApproval:{...legacyApproval,variantId:gid('ProductVariant',999)}},
 {priorCredit:true},{priorReceipt:true},{aliasConflict:true},{locationReady:false},
 {mutate:({order})=>{order.fulfillments.push({id:gid('Fulfillment',999),status:'CANCELLED'});}},
 {attempted:true}];
 for(const opts of negatives){
  const f=setup(t,{legacy:true,legacyApproval,packed:10,received:10,...opts});
  const ledger=path.join(f.dir,'completion-fulfillments-v1.json'),all=JSON.parse(fs.readFileSync(ledger));
  all[f.jobKey].status='needs_review';all[f.jobKey].error=identity.SKU_REVIEW;
  if(opts.attempted)all[f.jobKey].orders[orderId]={attemptedAt:'2026-11-14T11:00:00Z'};
  fs.writeFileSync(ledger,JSON.stringify(all));
  assert.equal((await f.service.run(f.jobKey)).status,'needs_review');assert.equal(f.calls.length,0);assert.equal(f.findFoodShipment().legacyIdentityReview,undefined);
 }
});
test('order reader lacks duplicateSkuCount; strict inventory reader independently verifies identical native IDs and fails closed',async()=>{
 const v={id:variantId,sku:newSku,inventoryItem:{id:inventoryId,sku:newSku,tracked:true}},line={sku:oldSku,variant:v},order={lineItems:{nodes:[line]}};
 const fresh={...v,inventoryItem:{...v.inventoryItem,duplicateSkuCount:0}};
 const verifier=async(q,vars)=>{assert.equal(q,identity.DUPLICATE_QUERY);assert.equal(vars.id,variantId);return {productVariant:fresh};};
 await identity.hydrateDriftInventory(order,verifier);assert.equal(v.inventoryItem.duplicateSkuCount,0);
 for(const invalid of [{...fresh,id:gid('ProductVariant',999)},{...fresh,inventoryItem:{...fresh.inventoryItem,id:gid('InventoryItem',999)}},{...fresh,sku:'OTHER'}]){
   await identity.hydrateDriftInventory(order,async()=>({productVariant:invalid}));assert.equal(v.inventoryItem.duplicateSkuCount,undefined);
 }
 await identity.hydrateDriftInventory(order,async()=>{throw Error('access denied');});assert.equal(v.inventoryItem.duplicateSkuCount,undefined);
});
