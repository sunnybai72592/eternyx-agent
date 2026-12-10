import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runBasicQualification } from '../src/basic-qualification-run.mjs';
import { getStagingCase, stagingCaseIds } from '../src/basic-staging-cases.mjs';
import { PROFILE } from '../src/openrouter-mock-transport.mjs';

async function setup(t, failure) {
  const parent = await mkdtemp(join(tmpdir(), 'basic-qualification-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, 'run');
  const counts = { completions: 0, lookups: 0 };
  async function fetcher(url, options) {
    if (url.endsWith('/endpoints')) return Response.json({ data: { id: PROFILE.model, endpoints: [{
      tag: PROFILE.providerSlug, provider_name: PROFILE.providerLabel, status: 0,
      pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools','tool_choice']
    }] } });
    if (options.method === 'GET') {
      counts.lookups++;
      const id = new URL(url).searchParams.get('id');
      return Response.json({ data: { id, model: PROFILE.model, provider_name: PROFILE.providerLabel,
        cancelled: false, total_cost: failure === 'billing' ? 1 : 0, finish_reason: id.endsWith('-call') ? 'tool_calls' : 'stop' } });
    }
    counts.completions++;
    const body = JSON.parse(options.body);
    const first = body.messages.at(-1).role === 'user';
    const caseId = stagingCaseIds.find(id => getStagingCase(id).objective === body.messages[1].content);
    const task = getStagingCase(caseId);
    const message = first ? { role: 'assistant', tool_calls: [{ id: 'fixture', type: 'function', function: {
      name: body.tools[0].function.name, arguments: JSON.stringify(task.input) } }] } :
      { role: 'assistant', content: JSON.stringify(task.expected) };
    return Response.json({ id: failure === 'duplicate' ? 'gen-same' : 'gen-' + caseId + (first ? '-call' : '-answer'),
      model: PROFILE.model, provider: PROFILE.providerLabel, usage: { cost: failure === 'cost' ? null : 0 },
      choices: [{ finish_reason: first ? 'tool_calls' : 'stop', message }] });
  }
  return { options: { directory, key: 'fake-test-key', fetcher }, counts };
}

for (const [failure, completions, lookups] of [[undefined,6,6], ['duplicate',2,0], ['cost',1,0], ['billing',6,1]]) {
  test('qualification evidence: ' + (failure ?? 'complete'), async t => {
    const { options, counts } = await setup(t, failure);
    const result = await runBasicQualification(options);
    assert.equal(result.passed, !failure);
    assert.deepEqual(counts, { completions, lookups });
    assert.deepEqual(JSON.parse(await readFile(join(options.directory, 'result.json'))), result);
    const files = await readdir(options.directory);
    assert.equal(files.includes('columns.json'), completions === 6);
    assert.ok(files.includes('sum-started.json') && files.includes('sum.json'));
    await assert.rejects(runBasicQualification(options), { code: 'EEXIST' });
    assert.deepEqual(counts, { completions, lookups });
  });
}
test('missing key makes no requests or directory', async t => {
  const { options, counts } = await setup(t);
  await assert.rejects(runBasicQualification({ ...options, key: '' }), /STAGING_KEY_REQUIRED/);
  await assert.rejects(readdir(options.directory), { code: 'ENOENT' });
  assert.deepEqual(counts, { completions: 0, lookups: 0 });
});

test('process exit during second completion preserves earlier generation evidence', async t => {
  const { options } = await setup(t);
  const program = `
    import { runBasicQualification } from './src/basic-qualification-run.mjs';
    import { PROFILE } from './src/openrouter-mock-transport.mjs';
    let calls = 0;
    await runBasicQualification({ directory: process.argv[1], key: 'fixture-private-key', async fetcher(url) {
      if (url.endsWith('/endpoints')) return Response.json({data:{ id: PROFILE.model, endpoints:[{
        tag: PROFILE.providerSlug, provider_name: PROFILE.providerLabel, status: 0,
        pricing:{prompt:'0',completion:'0'}, supported_parameters:['tools','tool_choice']
      }]}});
      if (++calls === 2) process.exit(73);
      return Response.json({id:'gen-first', model:PROFILE.model, provider:PROFILE.providerLabel,
        usage:{cost:0}, choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{
          id:'first',type:'function',function:{name:'math_sum',arguments:'{"values":[17,-4,9]}'}
        }]}}]});
    }});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module','-e',program,options.directory],
    { cwd: new URL('../', import.meta.url), timeout: 10000, encoding: 'utf8' });
  assert.equal(child.status, 73, child.stderr);
  const files = (await readdir(options.directory)).sort();
  assert.deepEqual(files, ['sum-attempt-1-response.json','sum-attempt-1-started.json',
    'sum-attempt-2-started.json','sum-started.json']);
  const response = JSON.parse(await readFile(join(options.directory, files[0])));
  assert.equal(response.generationId, 'gen-first');
  assert.equal(response.reportedCost, 0);
  assert.equal(response.phase, 'response');
  assert.ok(!JSON.stringify(response).includes('fixture-private-key'));
  await assert.rejects(runBasicQualification(options), {code:'EEXIST'});
});

test('unwritable attempt marker prevents the corresponding completion', async t => {
  const { options, counts } = await setup(t);
  const fetcher = async (url, request) => {
    if (url.endsWith('/endpoints')) {
      await mkdir(join(options.directory, 'sum-attempt-1-started.json.tmp'));
    }
    return options.fetcher(url, request);
  };
  const result = await runBasicQualification({ ...options, fetcher });
  assert.equal(result.reason, 'ATTEMPT_EVIDENCE_WRITE_FAILED');
  assert.equal(counts.completions, 0);
  assert.equal(result.passed, false);
});
