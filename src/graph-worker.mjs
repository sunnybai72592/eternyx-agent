import { parentPort, workerData, threadId } from 'node:worker_threads';
import { executeMission } from './core.mjs';
if(!parentPort)throw Error('WORKER_ONLY');
try {
 const result=executeMission({objective:'Bounded local worker task',tasks:[workerData]});
 parentPort.postMessage({receipt:result.receipts[0],threadId});
}catch{parentPort.postMessage({error:'WORKER_TASK_FAILED'});}
