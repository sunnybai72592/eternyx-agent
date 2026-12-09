import { createReadStream } from 'node:fs';
import { reviewBasicStagingReports } from '../src/basic-staging-review.mjs';

async function readReport(path) {
  const chunks = [];
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    if (size > 65536) throw Error('REPORT_TOO_LARGE');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
}

try {
  const paths = process.argv.slice(2);
  if (paths.length > 3) throw Error('TOO_MANY_FILES');
  const reports = [];
  for (const path of paths) reports.push(await readReport(path));
  const review = reviewBasicStagingReports(reports);
  console.log(JSON.stringify(review, null, 2));
  if (!review.consistent) process.exitCode = 1;
} catch {
  console.error('INVALID_STAGING_REPORT_INPUT');
  process.exitCode = 2;
}
