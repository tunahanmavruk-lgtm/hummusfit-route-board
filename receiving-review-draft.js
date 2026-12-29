// A review draft is deliberately not a verified shipment. Only an explicitly
// configured, single local order may be revealed to the upgraded Receiving GET.
function allowReviewDraft({store,source,record,shipment,header,env=process.env}) {
  const id=env.RECEIVING_REVIEW_DRAFT_ORDER_ID, destination=env.RECEIVING_REVIEW_DRAFT_STORE;
  return Boolean(header==='v1' && /^gid:\/\/shopify\/Order\/\d+$/.test(id||'') &&
    destination && destination===store && source?.orderId===id && record?.orderId===id &&
    record.completedAt && shipment?.foodShipmentVersion==='verified-food-shipment-v1' &&
    shipment.status==='needs_review' && !shipment.verifiedAt &&
    shipment.error==='Food SKU or tracked Shopify inventory item needs review before shipment' &&
    shipment.orders?.length===1 && shipment.orders[0].orderId===id &&
    !shipment.orders[0].attemptedAt && !shipment.orders[0].ok);
}
module.exports={allowReviewDraft};
