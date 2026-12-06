import {pathToFileURL} from 'node:url';

const validSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value);
const validId = value => Number.isSafeInteger(value) && value > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;
const label = value => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 300)
  : 'unknown';
const page = (url, query) => url + '?' + new URLSearchParams(query);

async function json(fetcher, url) {
  const response = await fetcher(url, {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: {Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10'}
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error(response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0'
      ? 'GitHub rate limit reached' : 'GitHub HTTP ' + response.status);
  }
  const stream = response.body?.getReader();
  if (!stream) throw Error('GitHub returned no body');
  try {
    let size = 0;
    const chunks = [];
    for (;;) {
      const {done, value} = await stream.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4 * 1024 * 1024) {
        await stream.cancel();
        throw Error('GitHub response exceeded the size limit');
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { stream.releaseLock(); }
}

const reason = e => /^GitHub (?:rate limit reached|HTTP \d+|response exceeded the size limit|returned no body)$/.test(e?.message)
  ? e.message : 'GitHub evidence could not be read or validated';
async function evidence(url, fetcher, parse) {
  try { return {source: url, state: 'observed', ...parse(await json(fetcher, url))}; }
  catch (e) { return {source: url, state: 'unavailable', reason: reason(e)}; }
}
function requireShape(ok) { if (!ok) throw Error('Unexpected GitHub data'); }

export async function inspectRelease({repo, base, head}, fetcher = fetch) {
  if (typeof repo !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9_.-]{1,100}$/i.test(repo)
      || ['.', '..'].includes(repo.split('/')[1]) || !validSha(base) || !validSha(head))
    throw Error('Use owner/repo and two full 40-character commit SHAs');
  base = base.toLowerCase();
  head = head.toLowerCase();
  const api = 'https://api.github.com/repos/' + repo;
  const ui = 'https://github.com/' + repo;
  const [changes, checks, deployments] = await Promise.all([
    evidence(page(api + '/compare/' + base + '...' + head, {per_page: 1}), fetcher, data => {
      requireShape(data?.base_commit?.sha === base && Array.isArray(data.files) &&
        count(data.ahead_by) && count(data.behind_by) &&
        ['ahead', 'behind', 'diverged', 'identical'].includes(data.status));
      requireShape(data.files.every(f => typeof f?.filename === 'string' &&
        typeof f.status === 'string' && count(f.additions) && count(f.deletions)));
      return {url: ui + '/compare/' + base + '...' + head, relation: data.status,
        ahead: data.ahead_by, behind: data.behind_by, possiblyTruncated: data.files.length >= 300,
        files: data.files.slice(0, 300).map(f => ({path: label(f.filename), change: label(f.status),
          ...(typeof f.previous_filename === 'string' ? {previousPath: label(f.previous_filename)} : {}),
          added: f.additions, removed: f.deletions}))};
    }),
    evidence(page(api + '/actions/runs', {head_sha: head, event: 'push', per_page: 30}), fetcher, data => {
      requireShape(count(data?.total_count) && Array.isArray(data.workflow_runs) &&
        data.workflow_runs.every(r => validId(r?.id) && r.head_sha === head &&
          r.event === 'push' && typeof r.status === 'string' &&
          (r.conclusion === null || typeof r.conclusion === 'string')));
      return {total: data.total_count, possiblyTruncated: data.total_count > Math.min(data.workflow_runs.length, 30),
        runs: data.workflow_runs.slice(0, 30).map(r => ({name: label(r.name), status: label(r.status),
          conclusion: r.conclusion === null ? null : label(r.conclusion),
          url: ui + '/actions/runs/' + r.id}))};
    }),
    evidence(page(api + '/deployments', {sha: head, per_page: 5}), fetcher, data => {
      requireShape(Array.isArray(data) && data.every(d => validId(d?.id) && d.sha === head));
      return {possiblyTruncated: data.length >= 5,
        records: data.slice(0, 5).map(d => ({id: d.id, environment: label(d.environment)}))};
    })
  ]);
  if (deployments.records) await Promise.all(deployments.records.map(async record => {
    record.statuses = await evidence(page(api + '/deployments/' + record.id + '/statuses', {per_page: 10}),
      fetcher, data => {
        requireShape(Array.isArray(data) && data.every(s => validId(s?.id) &&
          typeof s.state === 'string' && Number.isFinite(Date.parse(s.created_at))));
        const recent = data.slice(0, 10).sort((a,b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
        const latest = recent[0];
        return {latestObserved: latest ? {state: label(latest.state), at: new Date(latest.created_at).toISOString(),
          source: api + '/deployments/' + record.id + '/statuses/' + latest.id} : null,
          possiblyTruncated: data.length >= 10};
      });
  }));
  return {schema: 'eternyx-release-detective-v1', repository: repo, base, head,
    observedAt: new Date().toISOString(), changes, checks, deployments,
    limits: ['GitHub push workflow runs only, not branch protection or every external check.',
      'Deployment records are historical evidence, not proof of what is live. Missing records do not prove nothing deployed.',
      'For diverged or behind revisions GitHub compares changes from the merge base, not a release-to-release file diff.']};
}

export function renderRelease(report) {
  const {repository, base, head, observedAt, changes, checks, deployments, limits} = report;
  const lines = ['Release Detective: ' + repository, base.slice(0, 12) + ' -> ' + head.slice(0, 12), observedAt];
  const section = (title, item) => {
    lines.push('', title + ' [' + item.state + ']', item.source);
    if (item.reason) lines.push(item.reason);
    if (item.possiblyTruncated) lines.push('Result limit reached; more evidence may exist.');
  };
  section('Code changes', changes);
  if (changes.files) {
    lines.push(changes.relation + '; ' + changes.ahead + ' ahead, ' + changes.behind + ' behind; ' + changes.files.length + ' changed files shown.', changes.url);
    for (const f of changes.files) lines.push('  ' + f.change + ' ' + (f.previousPath ? f.previousPath + ' -> ' : '') + f.path + ' (+' + f.added + '/-' + f.removed + ')');
  }
  section('Push workflows for exact head', checks);
  if (checks.runs?.length === 0) lines.push('No matching push workflow runs found.');
  for (const run of checks.runs ?? []) lines.push('  ' + run.name + ': ' + run.status + (run.conclusion ? ' / ' + run.conclusion : '') + ' ' + run.url);
  section('GitHub deployment records for exact head', deployments);
  if (deployments.records?.length === 0) lines.push('No matching GitHub deployment records found.');
  for (const record of deployments.records ?? []) {
    const s = record.statuses;
    lines.push('  ' + record.environment + ': ' + (s.latestObserved?.state ?? s.reason ?? 'No status recorded') +
      ' ' + (s.latestObserved?.source ?? s.source));
  }
  return [...lines, '', ...limits].join('\n');
}

async function main(args) {
  const usage = 'Usage: node src/release-detective.mjs owner/repo <base SHA> <head SHA> [--json]';
  if (args.length === 1 && args[0] === '--help') { console.log(usage); return; }
  if (args.length < 3 || args.length > 4 || (args.length === 4 && args[3] !== '--json')) {
    console.error(usage); process.exitCode = 2; return;
  }
  try {
    const [repo,base,head] = args;
    const report = await inspectRelease({repo,base,head});
    console.log(args[3] === '--json' ? JSON.stringify(report, null, 2) : renderRelease(report));
    if ([report.changes,report.checks,report.deployments,
      ...(report.deployments.records ?? []).map(d => d.statuses)].some(part => part.state !== 'observed'))
      process.exitCode = 1;
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
