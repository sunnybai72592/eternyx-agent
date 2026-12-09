import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stagingCaseIds } from './basic-staging-cases.mjs';
import { runBasicStagingProbe } from './basic-staging-probe.mjs';
import { reviewBasicGenerationActivity } from './basic-generation-review.mjs';
import { validGenerationId } from './basic-provider-http.mjs';

export async function runBasicQualification({ directory, key, fetcher = fetch }) {
  if (typeof key !== 'string' || !key.trim()) throw Error('STAGING_KEY_REQUIRED');
  // Exclusive creation also prevents another invocation using the same evidence path.
  await mkdir(directory, { mode: 0o700 });
  async function save(name, data) {
    const target = join(directory, name + '.json');
    await writeFile(target + '.tmp', JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(target + '.tmp', target);
  }
  async function recordAttempt(event) {
    try {
      await save(event.caseId + '-attempt-' + event.attempt + '-' + event.phase,
        { ...event, recordedAt: new Date().toISOString() });
    } catch {
      throw Error('ATTEMPT_EVIDENCE_WRITE_FAILED');
    }
  }
  const reports = [];
  const ids = new Set();
  for (const caseId of stagingCaseIds) {
    await save(caseId + '-started', { caseId, startedAt: new Date().toISOString() });
    const report = await runBasicStagingProbe({ key, fetcher, caseId, recordAttempt });
    await save(caseId, report);
    reports.push(report);
    let reason = report.reason;
    if (report.verified) {
      for (const id of report.generationIds) {
        if (!validGenerationId(id) || ids.has(id)) {
          reason = 'GENERATION_ID_UNCONFIRMED';
          break;
        }
        ids.add(id);
      }
    }
    if (!report.verified || reason) {
      const result = { passed: false, caseId, reason };
      await save('result', result);
      return result;
    }
  }
  const activity = await reviewBasicGenerationActivity(reports, { key, fetcher });
  const result = { passed: activity.metadataMatched, activity };
  await save('result', result);
  return result;
}
