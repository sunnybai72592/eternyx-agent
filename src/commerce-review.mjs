import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const money=v=>int(v,-1000000000000,1000000000000);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const schema='eternyx-commerce-settlement-v1';
const kinds=['sale','refund','fee','fee_credit','adjustment'];
const compare=(a,b)=>a.id<b.id?-1:a.id>b.id?1:0;
function normalize(s){
 if(!exact(s,['sellerId','settlementId','currency','reportedPayoutMinor','orders','transactions'])||!label(s.sellerId)||!label(s.settlementId)||typeof s.currency!=='string'||!/^[A-Z]{3}$/.test(s.currency)||!money(s.reportedPayoutMinor)||!Array.isArray(s.orders)||s.orders.length>200||!Array.isArray(s.transactions)||s.transactions.length>1000)deny('INVALID_COMMERCE_SNAPSHOT');
 const orders=[],transactions=[],orderIds=new Set(),transactionIds=new Set();
 for(const o of s.orders){
  if(!exact(o,['id','expectedNetMinor'])||!label(o.id)||orderIds.has(o.id)||!money(o.expectedNetMinor))deny('INVALID_COMMERCE_ORDER');
  orderIds.add(o.id);orders.push({id:o.id,expectedNetMinor:o.expectedNetMinor});
 }
 for(const t of s.transactions){
  if(!exact(t,['id','orderId','kind','amountMinor'])||!label(t.id)||transactionIds.has(t.id)||!kinds.includes(t.kind)||!money(t.amountMinor)||(t.orderId===null?t.kind!=='adjustment':!label(t.orderId)))deny('INVALID_COMMERCE_TRANSACTION');
  if((['sale','fee_credit'].includes(t.kind)&&t.amountMinor<=0)||(['refund','fee'].includes(t.kind)&&t.amountMinor>=0)||(t.kind==='adjustment'&&t.amountMinor===0))deny('INVALID_TRANSACTION_DIRECTION');
  transactionIds.add(t.id);transactions.push({id:t.id,orderId:t.orderId,kind:t.kind,amountMinor:t.amountMinor});
 }
 return {sellerId:s.sellerId,settlementId:s.settlementId,currency:s.currency,reportedPayoutMinor:s.reportedPayoutMinor,orders:orders.sort(compare),transactions:transactions.sort(compare)};
}
function evaluate(s){
 const orders=new Map(s.orders.map(o=>[o.id,{expected:BigInt(o.expectedNetMinor),observed:0n,count:0}]));
 const totals=new Map(kinds.map(k=>[k,0n]));
 let observed=0n,unmatched=0n,unallocated=0n;
 const exceptions=[];
 for(const t of s.transactions){
  const n=BigInt(t.amountMinor);observed+=n;totals.set(t.kind,totals.get(t.kind)+n);
  if(t.orderId===null){unallocated+=n;exceptions.push({kind:'unallocated_adjustment',transactionId:t.id,amountMinor:n.toString()});}
  else if(!orders.has(t.orderId)){unmatched+=n;exceptions.push({kind:'unmatched_transaction',transactionId:t.id,orderId:t.orderId,amountMinor:n.toString()});}
  else {const o=orders.get(t.orderId);o.observed+=n;o.count++;}
 }
 let expected=0n;
 const orderResults=[...orders].map(([id,o])=>{
  expected+=o.expected;const delta=o.observed-o.expected;
  const status=o.count===0?'no_activity':delta===0n?'matched':'difference';
  if(status!=='matched')exceptions.push({kind:status==='no_activity'?'missing_order_activity':'order_net_difference',orderId:id,differenceMinor:delta.toString()});
  return {id,expectedNetMinor:o.expected.toString(),observedNetMinor:o.observed.toString(),differenceMinor:delta.toString(),transactionCount:o.count,status};
 });
 const payout=BigInt(s.reportedPayoutMinor),payoutDifference=payout-observed;
 if(payoutDifference!==0n)exceptions.push({kind:'payout_difference',differenceMinor:payoutDifference.toString()});
 const hasActivity=s.orders.length>0&&s.transactions.length>0;
 return {schema:'eternyx-commerce-reconciliation-v1',sellerId:s.sellerId,settlementId:s.settlementId,currency:s.currency,evidenceHash:hash(s),scope:'supplied-normalized-data-only',orderCount:s.orders.length,transactionCount:s.transactions.length,
 totals:{...Object.fromEntries([...totals].map(([k,v])=>[k+'Minor',v.toString()])),expectedOrderNetMinor:expected.toString(),observedTransactionNetMinor:observed.toString(),unmatchedTransactionNetMinor:unmatched.toString(),unallocatedAdjustmentNetMinor:unallocated.toString(),reportedPayoutMinor:payout.toString(),payoutDifferenceMinor:payoutDifference.toString()},
 orders:orderResults,exceptions,conclusion:exceptions.length?'exceptions_reported':hasActivity?'balanced_supplied_records':'insufficient_activity',paymentVerified:false,marketplaceConnected:false,externalActions:false};
}
export function createCommerceReview({mode='locked',sellerId,snapshot,clock=Date.now}={}){
 if(mode!=='offline-review')deny('COMMERCE_LOCKED');
 if(!label(sellerId)||typeof clock!=='function')deny('INVALID_COMMERCE_CONFIG');
 const evidence=normalize(structuredClone(snapshot));
 if(evidence.sellerId!==sellerId)deny('COMMERCE_SCOPE_DENIED');
 const reviewHash=hash({schema,evidence});
 let last=-1,state='awaiting_review';
 const now=()=>{const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('INVALID_CLOCK');last=t;return t;};
 const createdAt=now(),expiresAt=createdAt+300000;
 function refresh(){if(state==='awaiting_review'&&now()>=expiresAt)state='expired';}
 function review(){refresh();return structuredClone({state,schema,evidence,reviewHash,expiresAt});}
 function reconcile(confirmation){
  refresh();if(state!=='awaiting_review')deny('COMMERCE_REVIEW_INACTIVE');
  if(confirmation!=='APPROVE '+reviewHash)deny('COMMERCE_APPROVAL_REQUIRED');
  state='completed';return evaluate(evidence);
 }
 function cancel(){refresh();if(state!=='awaiting_review')deny('COMMERCE_REVIEW_INACTIVE');state='cancelled';}
 return Object.freeze({review,reconcile,cancel});
}
export function verifyCommerceReport(snapshot,report){
 try{return isDeepStrictEqual(evaluate(normalize(structuredClone(snapshot))),report);}catch{return false;}
}
