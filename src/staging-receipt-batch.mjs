import {createHash} from 'node:crypto';
import {verifyStagingReceipt,maxReceiptBytes} from './staging-receipt.mjs';

export const maxReferences = 8;
export const maxReceipts = 16;
export const maxReferenceBytes = 1024;
const digest = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const valid = (pattern,value) => typeof value === 'string' && pattern.test(value);

function parse(text,limit) {
  if (typeof text !== 'string' || Buffer.byteLength(text)>limit) throw Error('BATCH_INPUT_LIMIT');
  return JSON.parse(text);
}

export function reconcileReceipts(references, receipts) {
  if (!Array.isArray(references) || !references.length || references.length>maxReferences ||
      !Array.isArray(receipts) || receipts.length>maxReceipts) throw Error('BATCH_INPUT_LIMIT');
  const jobs = new Map();
  let owner;
  for (const text of references) {
    const ref=parse(text,maxReferenceBytes);
    if (ref?.schema!=='eternyx-review-reference-v1' || Object.keys(ref).length!==4 ||
        !valid(uuid,ref.jobId) || !valid(digest,ref.reviewHash) || !valid(digest,ref.ownerBinding)) throw Error('INVALID_REVIEW_REFERENCE');
    if (jobs.has(ref.jobId)) throw Error('DUPLICATE_REVIEW_REFERENCE');
    if (owner && owner!==ref.ownerBinding) throw Error('MIXED_REVIEW_OWNERS');
    owner=ref.ownerBinding;
    jobs.set(ref.jobId,{ref,submissions:[]});
  }
  let unreadable=0,unexpected=0;
  for (const text of receipts) {
    let job;
    try { job=parse(text,maxReceiptBytes); } catch { unreadable++;continue; }
    if (!valid(uuid,job?.id)) { unreadable++;continue; }
    const slot=jobs.get(job.id);
    if (!slot) { unexpected++;continue; }
    slot.submissions.push({text,job});
  }
  const rows=[];
  let verifiedTasks=0,failedComparisons=0;
  for (const jobId of [...jobs.keys()].sort()) {
    const {ref,submissions}=jobs.get(jobId);
    const row={jobId,reviewHash:ref.reviewHash};
    if (!submissions.length) row.status='missing';
    else if (submissions.length>1) row.status='duplicate';
    else {
      const {text,job}=submissions[0];
      try {
        if (job.manifest?.ownerBinding!==owner) throw Error('OWNER_MISMATCH');
        const checked=verifyStagingReceipt(text,jobId,ref.reviewHash);
        row.status='verified';
        row.verifiedTasks=checked.verifiedTasks;
        row.resultHash=job.result.resultHash;
        row.failedComparisons=job.result.tasks.filter(task=>task.receipt.output.matches===false).map(task=>task.id);
        verifiedTasks+=row.verifiedTasks;
        failedComparisons+=row.failedComparisons.length;
      } catch { row.status='invalid'; }
    }
    rows.push(row);
  }
  const complete=rows.every(row=>row.status==='verified') && unexpected===0 && unreadable===0;
  const body={schema:'eternyx-receipt-reconciliation-v1',complete,verifiedTasks,failedComparisons,unexpected,unreadable,rows};
  return {...body,reportHash:createHash('sha256').update(JSON.stringify(body)).digest('hex')};
}
