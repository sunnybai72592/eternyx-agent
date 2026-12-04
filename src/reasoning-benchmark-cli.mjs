import { compareRecordings, maxBytes, objectives, suite } from './reasoning-benchmark.mjs';

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--objectives') {
    console.log(JSON.stringify({ suite, objectives: objectives() }, null, 2));
  } else if (args.length === 0) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw Error('INPUT_TOO_LARGE');
      chunks.push(chunk);
    }
    const input = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    const report = await compareRecordings(input);
    console.log(JSON.stringify(report, null, 2));
    if (report.decision === 'hold') process.exitCode = 1;
  } else throw Error('INVALID_ARGUMENTS');
} catch {
  console.error('Benchmark requires a complete, bounded UTF-8 recording or --objectives.');
  process.exitCode = 2;
}
