import { reviewBasicStagingReports } from './basic-staging-review.mjs';
import { PROFILE } from './openrouter-mock-transport.mjs';
import { readJson, validGenerationId } from './basic-provider-http.mjs';

// Independently look up metadata for submitted IDs. OpenRouter does not
// attest the corresponding local prompts, results, or receipt hashes here.
export async function reviewBasicGenerationActivity(reports, { key, fetcher = fetch }) {
  const local = reviewBasicStagingReports(reports);
  const checks = [];
  const result = reason => ({ local, checks, metadataMatched: reason === null, reason });
  if (!local.consistent) return result('LOCAL_REPORTS_INCONSISTENT');
  const seen = new Set();
  for (const { generationIds } of reports) {
    if (!Array.isArray(generationIds) || generationIds.length !== 2) return result('MISSING_GENERATION_IDS');
    for (const id of generationIds) {
      if (!validGenerationId(id) || seen.has(id)) return result('INVALID_OR_REUSED_GENERATION_ID');
      seen.add(id);
    }
  }
  if (typeof key !== 'string' || !key.trim()) return result('STAGING_KEY_REQUIRED');
  for (const { caseId, generationIds } of reports) {
    for (const [index, id] of generationIds.entries()) {
      let record;
      try {
        const response = await readJson(fetcher, 'https://openrouter.ai/api/v1/generation?id=' + id,
          { method: 'GET', headers: { Authorization: 'Bearer ' + key } });
        record = response?.data;
      } catch {
        return result('METADATA_UNAVAILABLE');
      }
      const matched = record?.id === id && record.model === PROFILE.model &&
        record.provider_name === PROFILE.providerLabel && record.total_cost === 0 &&
        record.cancelled === false && record.finish_reason === (index === 0 ? 'tool_calls' : 'stop');
      checks.push({ caseId, attempt: index + 1, matched });
      if (!matched) return result('METADATA_MISMATCH');
    }
  }
  return result(null);
}
