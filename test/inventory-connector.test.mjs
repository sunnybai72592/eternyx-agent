import test from 'node:test';
import assert from 'node:assert/strict';
import {createConnectorRegistry} from '../src/connector-sdk.mjs';
import {createInventoryDefinition} from '../src/inventory-connector.mjs';
const scope={actor:'operator',tenant:'local'},rows=[{id:'stock-a',warehouse:'warehouse-a',sku:'sku-1',quantity:12},{id:'stock-b',warehouse:'warehouse-b',sku:'sku-1',quantity:90}];
test('inventory uses the merged data-only registry, projection, review and receipt verification',()=>{
 const registry=createConnectorRegistry({mode:'offline-rehearsal',scope});
 registry.register(createInventoryDefinition({scope,revision:'v1',rows,allowedIds:['stock-a']}));
 const input={eventId:'lookup',connectorId:'inventory',operationId:'stock-lookup',resourceId:'stock-a'};
 assert.throws(()=>registry.prepare({...input,resourceId:'stock-b'}),/RESOURCE_DENIED/);
 const review=registry.prepare(input);assert.equal(review.result,null);
 const done=registry.execute({id:review.id,reviewHash:review.reviewHash,confirmation:'APPROVE '+review.reviewHash});
 assert.deepEqual(done.result.output,{resourceId:'stock-a',values:{sku:'sku-1',quantity:12}});
 assert.equal(registry.verifyReceipt(done.id,done.result),true);
});
test('inventory rejects duplicate IDs, invalid quantities and implicit resource grants',()=>{
 const make=(r=rows,allowedIds=['stock-a'])=>createInventoryDefinition({scope,revision:'v1',rows:r,allowedIds});
 for(const r of [[rows[0],rows[0]],[{...rows[0],quantity:-1}],[{...rows[0],extra:true}]])assert.throws(()=>make(r),/INVALID_INVENTORY/);
 for(const ids of [[],['missing'],['stock-a','stock-a']])assert.throws(()=>make(rows,ids),/INVALID_INVENTORY/);
});
