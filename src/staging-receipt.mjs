import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requireMatch = condition => { if (!condition) throw Error('INVALID_STAGING_RECEIPT'); };
const integer = (n, limit) => Number.isSafeInteger(n) && Math.abs(n) <= limit;
const sum = values => Number(values.reduce((a,b) => a + BigInt(b), 0n));
const digest = /^[a-f0-9]{64}$/;
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const maxReceiptBytes = 32768;

function taskReceipt(task, input, output) {
  return {id:task.id,state:'verified',receipt:{tool:task.tool,inputHash:hash(input),output,outputHash:hash(output)}};
}

// Offline verification of the two published calculation contracts. Never dispatch a tool.
export function verifyStagingReceipt(text, jobId, approvedHash) {
  requireMatch(typeof text === 'string' && Buffer.byteLength(text) <= maxReceiptBytes);
  requireMatch(typeof jobId === 'string' && id.test(jobId) && typeof approvedHash === 'string' && digest.test(approvedHash));
  const job = JSON.parse(text);
  requireMatch(job?.state === 'completed' && job.id === jobId && job.reviewHash === approvedHash);
  const manifest = job.manifest;
  requireMatch(manifest?.id === jobId && typeof manifest.ownerBinding === 'string' && digest.test(manifest.ownerBinding) &&
    Number.isSafeInteger(manifest.expiresAt) && manifest.expiresAt >= 0 && hash(manifest) === approvedHash);
  const totals = manifest.schema === 'eternyx-stage-totals-v1';
  requireMatch(totals || manifest.schema === 'eternyx-stage-sample-v1');
  const values = totals ? manifest.graph?.tasks?.[0]?.input?.values : [12,25,8];
  requireMatch(Array.isArray(values) && values.length >= 1 && values.length <= 24 && values.every(v => integer(v,1000000)));
  const first = {id:'total',tool:'math.sum',input:{values},dependsOn:[]};
  const actual = sum(values);
  const tasks = [taskReceipt(first,first.input,{sum:actual})];
  let next, output, input;
  if (totals) {
    const expected = manifest.graph?.tasks?.[1]?.input?.expected;
    requireMatch(integer(expected,24000000));
    next = {id:'reconcile',tool:'math.compare-total',input:{expected},dependsOn:['total']};
    input = {expected,dependency:tasks[0].receipt.outputHash};
    output = {actual,expected,difference:actual-expected,matches:actual===expected};
  } else {
    next = {id:'check',tool:'math.sum',input:{values:[40,5]},dependsOn:['total']};
    input = next.input;
    output = {sum:sum(input.values)};
  }
  const objective = totals ? 'Reconcile a list of numbers against an expected total' : 'Verify two sample calculations in dependency order';
  requireMatch(isDeepStrictEqual(manifest,{schema:manifest.schema,id:jobId,ownerBinding:manifest.ownerBinding,
    expiresAt:manifest.expiresAt,graph:{objective,tasks:[first,next]}}));
  tasks.push(taskReceipt(next,input,output));
  const core = {schema:totals?'eternyx-stage-totals-result-v1':'eternyx-stage-sample-result-v1',
    jobId,reviewHash:approvedHash,tasks,externalActions:false};
  requireMatch(isDeepStrictEqual(job.result,{...core,resultHash:hash(core)}));
  return {verified:true,jobId,reviewHash:approvedHash,verifiedTasks:tasks.length,output};
}
