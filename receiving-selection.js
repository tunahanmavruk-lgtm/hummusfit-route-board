const {workflowCompletion}=require('./picking-workflow');
const DAY_MS=86400000;
const formatter=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
function easternParts(value){
  const time=Date.parse(value);if(!Number.isFinite(time))return null;
  const p=Object.fromEntries(formatter.formatToParts(time).map(x=>[x.type,x.value]));
  return {day:Math.floor(Date.UTC(+p.year,+p.month-1,+p.day)/DAY_MS),hour:+p.hour};
}
function deliveryDate(source,record=source){
  // Local orders placed from noon onward are for the following morning,
  // matching the existing local route window. Do not label an old archive
  // with the browser's calendar date.
  const dates=(source?.orders?.length?source.orders:[source]).map(o=>easternParts(o?.createdAt));
  if(!dates.length||dates.some(d=>!d))return null;
  const holidayOrderDay=Math.floor(Date.UTC(2026,10,25)/DAY_MS);
  const closedThanksgivingDay=holidayOrderDay+1;
  // Wednesday orders were delayed by the warehouse's Thanksgiving closure.
  // Receiving stays open for Friday's entire delivery day, independently of
  // the picking board's 2 PM cleanup. Other delivery cycles retain their dates.
  const days=dates.map(d=>{
    const scheduled=d.day+(d.hour>=12?1:0);
    return d.day===holidayOrderDay||scheduled===closedThanksgivingDay
      ?closedThanksgivingDay+1:scheduled;
  });
  if(new Set(days).size===1)return new Date(days[0]*DAY_MS).toISOString().slice(0,10);
  // An exact completed picking batch may combine a morning add-on with an
  // afternoon order for the next delivery. Use that batch's later date only
  // when completion proves both orders were present in this picking cycle.
  const latest=Math.max(...days),earliest=Math.min(...days);
  const parts=source?.orders||[],ids=parts.map(o=>o.id||o.orderId);
  const completed=easternParts(record?.completedAt);
  if(latest-earliest!==1||!completed||completed.day<latest-1||completed.day>latest||
      Date.parse(record.completedAt)<Math.max(...parts.map(o=>Date.parse(o.createdAt)))||
      ids.some(id=>!/^gid:\/\/shopify\/Order\/\d+$/.test(id||''))||new Set(ids).size!==ids.length||
      orderKey(ids.join(','))!==orderKey(source.orderId)||orderKey(record.orderId)!==orderKey(source.orderId))return null;
  return new Date(latest*DAY_MS).toISOString().slice(0,10);
}
const orderKey=value=>String(value||'').split(',').map(x=>x.trim()).sort().join(',');
function selectReceivingDelivery({order,liveRecord,essentialsRecord,archive,localStore,separationEnabled=false,now=new Date()}){
  const today=new Date(easternParts(now.toISOString()).day*DAY_MS).toISOString().slice(0,10);
  const eligible=s=>!localStore||deliveryDate(s,s===order?liveRecord:s)===today;
  const liveMatches=order&&liveRecord?.completedAt&&orderKey(order.orderId)===orderKey(liveRecord.orderId)&&
    (!localStore||workflowCompletion(order,liveRecord,essentialsRecord&&orderKey(essentialsRecord.orderId)===orderKey(order.orderId)?essentialsRecord:null,separationEnabled).allComplete);
  const archivedMatches=archive?.completedAt&&Array.isArray(archive.lineItems)&&eligible(archive);
  // A new order for this delivery must finish picking before it can replace
  // the immutable completed snapshot. Never combine another order's lines
  // with an earlier order's picking record.
  if(localStore&&order&&eligible(order)&&(!archivedMatches||orderKey(archive.orderId)!==orderKey(order.orderId))&&!liveMatches)return null;
  if(archivedMatches&&(!order||!eligible(order)||orderKey(archive.orderId)===orderKey(order.orderId)))return {record:archive,source:archive,essentialsRecord:archive.essentialsRecord};
  if(liveMatches&&eligible(order))return {record:liveRecord,source:order,essentialsRecord};
  return archivedMatches?{record:archive,source:archive,essentialsRecord:archive.essentialsRecord}:null;
}
module.exports={deliveryDate,selectReceivingDelivery,orderKey};
