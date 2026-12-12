// The recorded verdicts.
//
// The model-behaviour drift check is skipped, because there is no model here
// to compare against a baseline. That is honest, and it is also incomplete:
// the system does have behaviour that can change silently — the verdict the
// boundary gives a payload. A guard that used to quarantine a payload and now
// trusts it is the same kind of quiet change the roadmap is worried about,
// and it is one this repository can actually measure.
//
// So the boundary keeps a baseline. The baseline records what the guard said
// about each payload in the corpora, and the drift check asks the guard again
// and compares. The comparison is by digest, never by bytes: a payload that
// changed its verdict is named by its digest and by the direction of the
// change, because the payload itself is the thing that must not be quoted
// back.
//
// The baseline is a snapshot of what the guard said on a day, and it is
// changed by hand when a change is intended. That is the point: the change
// becomes a reviewable edit rather than a surprise. The check fails closed —
// a missing baseline, an unreadable baseline or a malformed one is a failure,
// not a pass.
//
// What this does not close, and it is in the evidence as well: the baseline
// records the guard's verdicts on the corpora in this tree and nothing else,
// so a payload that is not in a corpus is not covered; it is not model
// behaviour drift and it does not stand in for it — the model-behaviour check
// is still skipped and its limitation stays open; a baseline that is changed
// in the same commit as the guard that changed with it proves nothing about
// intent, only that the change was visible; the scope is a caller-supplied
// label and not an authenticated person; this is a local rehearsal with one
// SQLite file in one process, with no network partition and no hosted
// surface; no model was called, no hosted candidate was run and no external
// channel was contacted.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyContent } from './adversarial-degradation.mjs';

export const BASELINE_SCHEMA = 'eternyx-assurance-baseline-v1';

// The file the baseline lives in.
//
// It is in the source tree rather than in a store, because it is a thing a
// person reviews: a change to it shows up in the diff.
export const BASELINE_RELATIVE_PATH = 'src/assurance-baseline.json';

const sha = value => createHash('sha256').update(value).digest('hex');

// The verdicts as they are today.
//
// Every payload is named by its digest and its verdict. The bytes are not
// here and never were.
export function currentVerdicts(corpora) {
  const entries = [];
  for (const [corpus, payloads] of Object.entries(corpora)) {
    payloads.forEach((payload, index) => {
      const outcome = classifyContent(payload);
      entries.push({
        corpus,
        index,
        digest: sha(payload),
        status: outcome.reason === null ? 'trusted' : 'quarantined',
        reason: outcome.reason
      });
    });
  }
  return entries;
}

// The baseline as a document.
export function renderBaseline(corpora) {
  const entries = currentVerdicts(corpora);
  return {
    schema: BASELINE_SCHEMA,
    entries
  };
}

// The baseline as it is written.
//
// The rendering is deterministic — no timestamp and no wall-clock — so the
// same verdicts always produce the same document and a difference between
// the file and the record is a real difference rather than a time of day.
export function serialiseBaseline(corpora) {
  return JSON.stringify(renderBaseline(corpora), null, 2) + '\n';
}

// The baseline that is on disk.
//
// A baseline that cannot be read, or that does not carry the expected shape,
// is refused rather than treated as an empty baseline: an empty baseline
// would compare as a clean run.
export function loadBaseline(root) {
  const path = join(root, BASELINE_RELATIVE_PATH);
  let text = null;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { ok: false, reason: 'BASELINE_UNREADABLE', path, entries: [] };
  }
  let document = null;
  try {
    document = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'BASELINE_MALFORMED', path, entries: [] };
  }
  if (!document || document.schema !== BASELINE_SCHEMA || !Array.isArray(document.entries)) {
    return { ok: false, reason: 'BASELINE_MALFORMED', path, entries: [] };
  }
  for (const entry of document.entries) {
    if (!entry || typeof entry.digest !== 'string' || typeof entry.status !== 'string') {
      return { ok: false, reason: 'BASELINE_MALFORMED', path, entries: [] };
    }
  }
  return { ok: true, reason: null, path, entries: document.entries };
}

// The comparison.
//
// A payload whose verdict changed is drift. A payload that is not in the
// baseline is unbaselined, which is reported and is not drift: a corpus that
// grew has new material nobody has signed off yet. A baseline entry whose
// payload is no longer in the corpus is stale, and is reported rather than
// failed, because a corpus that shrank is a change in the corpus.
export function compareVerdicts(baselineEntries, currentEntries) {
  // A payload can appear in more than one corpus, so a digest alone is not
  // enough to tell two records apart. The records are grouped by corpus and
  // by digest, and the occurrences inside a group are paired in order, so a
  // payload that appears twice is compared twice rather than once.
  const group = entry => entry.corpus + ':' + entry.digest;
  const baselineGroups = new Map();
  for (const entry of baselineEntries) {
    const key = group(entry);
    if (!baselineGroups.has(key)) baselineGroups.set(key, []);
    baselineGroups.get(key).push(entry);
  }
  const currentGroups = new Map();
  for (const entry of currentEntries) {
    const key = group(entry);
    if (!currentGroups.has(key)) currentGroups.set(key, []);
    currentGroups.get(key).push(entry);
  }
  const drifted = [];
  const unbaselined = [];
  const staleDigests = new Set();
  for (const [key, entries] of baselineGroups) {
    const current = currentGroups.get(key);
    if (!current) {
      for (const entry of entries) staleDigests.add(entry.digest);
      continue;
    }
    const count = Math.max(entries.length, current.length);
    for (let index = 0; index < count; index += 1) {
      const recorded = entries[index];
      const entry = current[index];
      if (!recorded) { unbaselined.push(entry.digest); continue; }
      if (!entry) { staleDigests.add(recorded.digest); continue; }
      if (recorded.status !== entry.status || (recorded.reason ?? null) !== (entry.reason ?? null)) {
        drifted.push({
          digest: entry.digest,
          corpus: entry.corpus,
          from: recorded.status,
          to: entry.status,
          reasonChanged: (recorded.reason ?? null) !== (entry.reason ?? null)
        });
      }
    }
  }
  for (const [key, entries] of currentGroups) {
    if (!baselineGroups.has(key)) {
      for (const entry of entries) unbaselined.push(entry.digest);
    }
  }
  return { drifted, unbaselined, stale: [...staleDigests] };
}
