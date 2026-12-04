// Independent connector implemented without importing or modifying CORE.
export function createInventoryConnector(rows){
 if(!Array.isArray(rows)||rows.length<1||rows.length>128)throw Error('INVALID_INVENTORY');
 const inventory=new Map();
 for(const row of rows){
  if(!row||Object.getPrototypeOf(row)!==Object.prototype||Object.keys(row).length!==3||!['warehouse','sku','quantity'].every(k=>Object.hasOwn(row,k))||![row.warehouse,row.sku].every(s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(s))||!Number.isSafeInteger(row.quantity)||row.quantity<0||row.quantity>1000000)throw Error('INVALID_INVENTORY');
  const k=JSON.stringify([row.warehouse,row.sku]);if(inventory.has(k))throw Error('INVALID_INVENTORY');inventory.set(k,{...row});
 }
 const validate=({resource,input})=>input!==null&&typeof input==='object'&&Object.keys(input).length===1&&typeof input.sku==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(input.sku)&&inventory.has(JSON.stringify([resource,input.sku]));
 const read=({resource,input})=>({...inventory.get(JSON.stringify([resource,input.sku]))});
 const verify=({resource,input},out)=>{const expected=inventory.get(JSON.stringify([resource,input.sku]));return !!expected&&out!==null&&typeof out==='object'&&Object.keys(out).length===3&&out.warehouse===resource&&out.sku===input.sku&&out.quantity===expected.quantity;};
 return {id:'inventory',operations:[{id:'lookup',validate,read,verify}]};
}
