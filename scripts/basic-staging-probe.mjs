import { runBasicStagingProbe } from '../src/basic-staging-probe.mjs';

try {
  if (process.argv.length > 4 || process.argv[2] !== '--staging') throw Error('STAGING_FLAG_REQUIRED');
  const report = await runBasicStagingProbe({ key: process.env.ETERNYX_STAGING_OPENROUTER_KEY, caseId: process.argv[3] });
  console.log(JSON.stringify(report, null, 2));
  if (!report.verified) process.exitCode = 1;
} catch (error) {
  console.error(/^[A-Z0-9_]+$/.test(error.message) ? error.message : 'STAGING_PREFLIGHT_FAILED');
  process.exitCode = 1;
}
