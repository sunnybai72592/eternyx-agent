import { open } from 'node:fs/promises';
import { executeMission } from './core.mjs';
const limit = 256 * 1024;
try {
  if (process.argv.length !== 3) throw new Error('Usage: node src/cli.mjs <mission.json>');
  const f = await open(process.argv[2], 'r');
  let data;
  try {
    if (!(await f.stat()).isFile()) throw new Error('REGULAR_FILE_REQUIRED');
    const b = Buffer.alloc(limit + 1);
    let n = 0;
    while (n < b.length) {
      const {bytesRead} = await f.read(b,n,b.length-n,null);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n > limit) throw new Error('MISSION_FILE_TOO_LARGE');
    data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b.subarray(0,n)));
  } finally { await f.close(); }
  console.log(JSON.stringify(executeMission(data),null,2));
} catch(e) {
  console.error(JSON.stringify({status:'failed',error:e instanceof Error ? e.message : 'UNKNOWN_ERROR'}));
  process.exitCode = 1;
}
