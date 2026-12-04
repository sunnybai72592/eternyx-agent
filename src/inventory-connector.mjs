// Independent connector example: real scoped inventory lookup in a detached
// local fixture. No filesystem, network, credentials or external transactions.
const valid=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
export function createInventoryConnector({scope,items}){
 if(!scope||!valid(scope.actor)||!valid(scope.tenant)||!Array.isArray(items)||items.length>128)throw Error('INVALID_INVENTORY');
 const stock=new Map();
 for(const row of items){
  if(!row||Object.keys(row).length!==2||!Object.hasOwn(row,'sku')||!Object.hasOwn(row,'quantity')||!valid(row.sku)||!Number.isSafeInteger(row.quantity)||row.quantity<0||stock.has(row.sku))throw Error('INVALID_INVENTORY');
  stock.set(row.sku,row.quantity);
 }
 const manifest={id:'inventory-lookup',version:'1',scope:{actor:scope.actor,tenant:scope.tenant},mode:'local-read-only',input:[{name:'sku',type:'label'}],output:[{name:'sku',type:'label'},{name:'found',type:'boolean'},{name:'quantity',type:'integer'}]};
 return {manifest,invoke:({sku})=>({sku,found:stock.has(sku),quantity:stock.get(sku)??0}),verify:({sku},result)=>result.sku===sku&&result.found===stock.has(sku)&&result.quantity===(stock.get(sku)??0)};
}
