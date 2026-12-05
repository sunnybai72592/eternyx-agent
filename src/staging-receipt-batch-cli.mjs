import {openSync,closeSync,constants,fstatSync,readSync} from 'node:fs';
import {reconcileReceipts,maxReferences,maxReceipts,maxReferenceBytes} from './staging-receipt-batch.mjs';
import {maxReceiptBytes} from './staging-receipt.mjs';

function readBounded(path,limit) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    if (!stat.isFile() || stat.size>limit) throw Error('INVALID_FILE');
    const bytes=Buffer.alloc(limit+1);
    let used=0;
    while (used<bytes.length) {
      const n=readSync(fd,bytes,used,bytes.length-used,null);
      if (!n) break;
      used+=n;
    }
    if (used>limit) throw Error('INVALID_FILE');
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used));
  } finally { closeSync(fd); }
}

try {
  const args=process.argv.slice(2), split=args.indexOf('--receipts');
  if (args[0]!=='--reviews' || split<2 || split>maxReferences+1 ||
      args.length-split-1>maxReceipts || args.lastIndexOf('--receipts')!==split) throw Error('USAGE');
  const refs=args.slice(1,split).map(path=>readBounded(path,maxReferenceBytes));
  const receipts=args.slice(split+1).map(path=>readBounded(path,maxReceiptBytes));
  const report=reconcileReceipts(refs,receipts);
  console.log(JSON.stringify(report,null,2));
  if (!report.complete) process.exitCode=1;
} catch {
  console.error('Supply 1–8 review reference files after --reviews and 0–16 receipt files after --receipts. Inputs must be bounded UTF-8 JSON files, with unique review IDs for one owner.');
  process.exitCode=2;
}
