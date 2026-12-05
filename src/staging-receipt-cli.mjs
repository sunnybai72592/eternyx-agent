import {verifyStagingReceipt,maxReceiptBytes} from './staging-receipt.mjs';

try {
  if (process.argv.length !== 4) throw Error('usage');
  const chunks=[];
  let size=0;
  for await (const chunk of process.stdin) {
    size+=chunk.length;
    if (size>maxReceiptBytes) throw Error('size');
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
  console.log(JSON.stringify(verifyStagingReceipt(text,...process.argv.slice(2)),null,2));
} catch {
  console.error('Verification failed. Supply the reviewed job ID and hash as arguments and a completed calculation receipt on stdin.');
  process.exitCode=1;
}
