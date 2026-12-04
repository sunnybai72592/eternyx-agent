// Data-only inventory definition for the canonical CONNECT registry (PR #51).
// Explicit visible resources; no adapter callbacks or transport.
export function createInventoryDefinition({scope,revision,rows,allowedIds}){
 if(!Array.isArray(rows)||rows.length<1||rows.length>128||!Array.isArray(allowedIds)||allowedIds.length<1||allowedIds.length>128)throw Error('INVALID_INVENTORY');
 const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v)&&!['__proto__','constructor','prototype'].includes(v);
 const ids=new Set();
 const records=rows.map(row=>{
  if(!row||Object.getPrototypeOf(row)!==Object.prototype||Object.keys(row).length!==4||!['id','warehouse','sku','quantity'].every(k=>Object.hasOwn(row,k))||![row.id,row.warehouse,row.sku].every(label)||ids.has(row.id)||!Number.isSafeInteger(row.quantity)||row.quantity<0||row.quantity>1000000)throw Error('INVALID_INVENTORY');
  ids.add(row.id);return {id:row.id,values:{warehouse:row.warehouse,sku:row.sku,quantity:row.quantity}};
 });
 if(new Set(allowedIds).size!==allowedIds.length||!allowedIds.every(id=>ids.has(id)))throw Error('INVALID_INVENTORY');
 return {id:'inventory',revision,scope:structuredClone(scope),fields:['warehouse','sku','quantity'],operations:[{id:'stock-lookup',fields:['sku','quantity'],resourceIds:[...allowedIds]}],records};
}
