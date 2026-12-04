import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const schema='eternyx-enterprise-snapshot-v1';
function normalize(s){
 if(!exact(s,['businessId','asOf','currency','inventory','orders'])||!label(s.businessId)||typeof s.asOf!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(s.asOf)||!Number.isFinite(Date.parse(s.asOf))||new Date(s.asOf).toISOString().slice(0,10)!==s.asOf||typeof s.currency!=='string'||!/^[A-Z]{3}$/.test(s.currency)||!Array.isArray(s.inventory)||s.inventory.length<1||s.inventory.length>100||!Array.isArray(s.orders)||s.orders.length>100)deny('INVALID_ENTERPRISE_SNAPSHOT');
 const inventory=[],orders=[],skus=new Set(),ids=new Set();
 for(const i of s.inventory){
  if(!exact(i,['sku','availableUnits','reorderPoint'])||!label(i.sku)||skus.has(i.sku)||!integer(i.availableUnits,0,1000000)||!integer(i.reorderPoint,0,1000000))deny('INVALID_INVENTORY');
  skus.add(i.sku);inventory.push({sku:i.sku,availableUnits:i.availableUnits,reorderPoint:i.reorderPoint});
 }
 for(const o of s.orders){
  if(!exact(o,['id','status','lines'])||!label(o.id)||ids.has(o.id)||!['fulfilled','unallocated','allocated','cancelled'].includes(o.status)||!Array.isArray(o.lines)||o.lines.length<1||o.lines.length>20)deny('INVALID_ORDER');
  ids.add(o.id);const lines=[],seen=new Set();
  for(const l of o.lines){
   if(!exact(l,['sku','quantity','unitPriceMinor','unitCostMinor'])||!skus.has(l.sku)||seen.has(l.sku)||!integer(l.quantity,1,1000)||!integer(l.unitPriceMinor,0,100000000)||!integer(l.unitCostMinor,0,100000000))deny('INVALID_ORDER_LINE');
   seen.add(l.sku);lines.push({sku:l.sku,quantity:l.quantity,unitPriceMinor:l.unitPriceMinor,unitCostMinor:l.unitCostMinor});
  }
  lines.sort((a,b)=>a.sku<b.sku?-1:a.sku>b.sku?1:0);orders.push({id:o.id,status:o.status,lines});
 }
 inventory.sort((a,b)=>a.sku<b.sku?-1:a.sku>b.sku?1:0);orders.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 return {businessId:s.businessId,asOf:s.asOf,currency:s.currency,inventory,orders};
}
function evaluate(s){
 const items=new Map(s.inventory.map(i=>[i.sku,{...i,fulfilledUnits:0,unallocatedUnits:0,allocatedUnits:0,fulfilledSalesMinor:0n,fulfilledCostMinor:0n}]));
 const orderCounts={fulfilled:0,unallocated:0,allocated:0,cancelled:0};
 let openValue=0n;
 for(const o of s.orders){
  orderCounts[o.status]++;
  for(const l of o.lines){
   const item=items.get(l.sku),q=BigInt(l.quantity),value=q*BigInt(l.unitPriceMinor);
   if(o.status==='fulfilled'){
    item.fulfilledUnits+=l.quantity;item.fulfilledSalesMinor+=value;item.fulfilledCostMinor+=q*BigInt(l.unitCostMinor);
   }else if(o.status==='unallocated'||o.status==='allocated'){
    item[o.status+'Units']+=l.quantity;openValue+=value;
   }
  }
 }
 let sales=0n,cost=0n;const alerts=[];
 const products=[...items.values()].map(i=>{
  sales+=i.fulfilledSalesMinor;cost+=i.fulfilledCostMinor;
  const uncovered=Math.max(0,i.unallocatedUnits-i.availableUnits);
  const remaining=Math.max(0,i.availableUnits-i.unallocatedUnits);
  if(uncovered>0)alerts.push({sku:i.sku,kind:'unallocated_demand_shortfall',units:uncovered});
  if(remaining<i.reorderPoint)alerts.push({sku:i.sku,kind:'below_reorder_point',units:i.reorderPoint-remaining});
  if(i.fulfilledSalesMinor<i.fulfilledCostMinor)alerts.push({sku:i.sku,kind:'negative_gross_margin',units:null});
  return {...i,fulfilledSalesMinor:i.fulfilledSalesMinor.toString(),fulfilledCostMinor:i.fulfilledCostMinor.toString(),grossMarginMinor:(i.fulfilledSalesMinor-i.fulfilledCostMinor).toString(),uncoveredUnits:uncovered,remainingAfterUnallocatedDemand:remaining};
 });
 return {schema:'eternyx-enterprise-report-v1',evidenceHash:hash(s),businessId:s.businessId,asOf:s.asOf,currency:s.currency,scope:'supplied-snapshot-only',orderCounts,totals:{fulfilledSalesMinor:sales.toString(),fulfilledCostMinor:cost.toString(),grossMarginMinor:(sales-cost).toString(),openOrderValueMinor:openValue.toString()},products,alerts,externalActions:false,financialAccountsAccessed:false};
}
export function createEnterpriseReview({mode='locked',snapshot,clock=Date.now}={}){
 if(mode!=='offline-review')deny('ENTERPRISE_LOCKED');
 if(typeof clock!=='function')deny('INVALID_CLOCK');
 const evidence=normalize(structuredClone(snapshot));
 const reviewHash=hash({schema,evidence});
 const now=()=>{const n=clock();if(!integer(n,0,Number.MAX_SAFE_INTEGER-300000))deny('INVALID_CLOCK');return n;};
 const createdAt=now();let state='awaiting_review';
 function review(){return structuredClone({state,schema,evidence,reviewHash,expiresAt:createdAt+300000});}
 function analyze(confirmation){
  if(state!=='awaiting_review')deny('ENTERPRISE_REVIEW_INACTIVE');
  const t=now();if(t<createdAt||t>=createdAt+300000){state='expired';deny('ENTERPRISE_REVIEW_EXPIRED');}
  if(confirmation!=='APPROVE '+reviewHash)deny('ENTERPRISE_APPROVAL_REQUIRED');
  state='completed';return evaluate(evidence);
 }
 function cancel(){if(state!=='awaiting_review')deny('ENTERPRISE_REVIEW_INACTIVE');state='cancelled';}
 return Object.freeze({review,analyze,cancel});
}
export function verifyEnterpriseReport(snapshot,report){
 try{return isDeepStrictEqual(evaluate(normalize(structuredClone(snapshot))),report);}catch{return false;}
}
