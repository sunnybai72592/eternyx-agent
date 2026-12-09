import { checkBasicProvider } from '../src/basic-provider-preflight.mjs';

try {
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) throw Error('catalog too large');
    chunks.push(chunk);
  }
  const report = checkBasicProvider(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  console.log(JSON.stringify(report));
  if (!report.eligibleForProbe) process.exitCode = 1;
} catch {
  console.error('INVALID_ENDPOINT_CATALOG');
  process.exitCode = 2;
}
