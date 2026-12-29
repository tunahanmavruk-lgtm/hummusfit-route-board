// A review draft is deliberately not a verified shipment. Only explicitly
// configured exact local orders may be revealed to the upgraded Receiving GET.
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
  return Boolean(header==='v1' && isConfigured(id,store,env) && record?.orderId===id &&
    record.completedAt && shipment?.foodShipmentVersion==='verified-food-shipment-v1' &&
    shipment.status==='needs_review' && !shipment.verifiedAt &&
    shipment.error==='Food SKU or tracked Shopify inventory item needs review before shipment' &&
    shipment.orders?.length===1 && shipment.orders[0].orderId===id &&
    !shipment.orders[0].attemptedAt && !shipment.orders[0].ok);
}
module.exports={allowReviewDraft};
