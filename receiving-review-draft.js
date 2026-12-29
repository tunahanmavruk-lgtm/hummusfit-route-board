// A review draft is deliberately not a verified shipment. Only explicitly
// configured exact local orders or newly captured identity-review shipments.
const {VERSION,SKU_REVIEW}=require("./food-order-identity");
const validId=id=>typeof id==='string' && /^gid:\/\/shopify\/Order\/\d+$/.test(id);
function isConfigured(id,store,env) {
  if (!validId(id) || typeof store!=='string' || !store) return false;
  // Keep the existing emergency setting working unchanged during deployment.
  if (env.RECEIVING_REVIEW_DRAFT_ORDER_ID===id && env.RECEIVING_REVIEW_DRAFT_STORE===store) return true;
  // Additional explicit pairs remain private environment configuration. An
  // absent or malformed list never enables an additional draft.
  let pairs;
  try { pairs=JSON.parse(env.RECEIVING_REVIEW_DRAFT_ADDITIONAL_ORDERS||'[]'); }
  catch { return false; }
  if (!Array.isArray(pairs) || pairs.length>10 || pairs.some(p=>!p ||
    !validId(p.orderId) || typeof p.store!=='string' || !p.store)) return false;
  const ids=pairs.map(p=>p.orderId);
  if (new Set(ids).size!==ids.length || ids.includes(env.RECEIVING_REVIEW_DRAFT_ORDER_ID)) return false;
  return pairs.some(p=>p.orderId===id && p.store===store);
}
function allowReviewDraft({store,source,record,shipment,header,env=process.env}) {
  const id=source?.orderId;
  const ids=typeof id==='string'?id.split(','):[];
  const exactSet=ids.length>0&&ids.length<=20&&ids.every(validId)&&new Set(ids).size===ids.length&&
    shipment?.orders?.length===ids.length&&new Set(shipment.orders.map(o=>o.orderId)).size===ids.length&&
    shipment.orders.every(o=>ids.includes(o.orderId)&&!o.attemptedAt&&!o.ok);
  const futureReview=env.FOOD_IDENTITY_REVIEW_DRAFTS_ENABLED==='true'&&shipment?.foodIdentityVersion===VERSION&&shipment.store===store;
  return Boolean(header==='v1' && exactSet&&(isConfigured(id,store,env)||futureReview) && record?.orderId===id &&
    record.completedAt && shipment?.foodShipmentVersion==='verified-food-shipment-v1' &&
    shipment.status==='needs_review' && !shipment.verifiedAt &&
    shipment.error===SKU_REVIEW);
}
module.exports={allowReviewDraft};
