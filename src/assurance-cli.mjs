import { openAssuranceLedger, ASSURANCE_SCHEMA, ASSURANCE_REFUSALS, ASSURANCE_CHECK_KINDS, CLAIM_KINDS, CLAIM_STATES, MANUAL_GATE } from './assurance-registry.mjs';
import { assuranceSuite } from './assurance-suite.mjs';
import { assuranceClaims } from './assurance-claims.mjs';
import { assuranceObjectiveClaims } from './assurance-objectives.mjs';
import { buildPublishedLedger, HONESTY_PUBLISHER_SCHEMA } from './assurance-publisher.mjs';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// Operator CLI for the assurance registry and the public honesty ledger.
//
// The registry publishes claims and limitations, and every one of them is tied
// to the gate that would uphold it or show it is still true. This CLI runs
// the gates, prints the published ledger, and verifies the record the ledger
// was derived from.
//
//   run       run every registered gate and record the run
//   ledger    print the published ledger, with the state of every claim
//   claims    print the claims as they were registered
//   objectives print the objectives as they were registered
//   verify    recompute the chain of runs
//   catalog   print the checks, the claim kinds and the refusals
//   publish   render docs/honesty-ledger.md from a real run of the suite
//
// The path comes from the environment:
//
//   ETERNYX_ASSURANCE_LEDGER_PATH   the ledger's own store
//
// Nothing here runs on a schedule by itself: a scheduler outside this
// repository has to invoke it.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/assurance-cli.mjs run | ledger | claims | objectives | verify | catalog | publish';

// The root of this repository, which is where the published ledger lives.
const REPOSITORY_ROOT = fileURLToPath(new URL('../', import.meta.url));

function env(name) {
  const value = process.env[name];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function scope() {
  return { actor: env('ETERNYX_SCOPE_ACTOR') ?? 'local-operator', tenant: env('ETERNYX_SCOPE_TENANT') ?? 'local' };
}

function ledgerPath() {
  const path = env('ETERNYX_ASSURANCE_LEDGER_PATH');
  if (path === null) deny('ASSURANCE_LEDGER_PATH_REQUIRED');
  return path;
}

async function withLedger(fn) {
  const ledger = openAssuranceLedger(ledgerPath(), {
    mode: 'local-rehearsal',
    scope: scope(),
    checks: assuranceSuite(),
    claims: assuranceClaims(),
    objectives: assuranceObjectiveClaims()
  });
  try {
    return await fn(ledger);
  } finally {
    ledger.close();
  }
}

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (extra.length) deny('INVALID_ASSURANCE_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);

  if (command === 'run') {
    const report = await withLedger(ledger => ledger.run());
    say(report);
    if (report.status === 'failed') process.exitCode = 2;
    return;
  }
  if (command === 'ledger') {
    const published = await withLedger(ledger => ledger.ledger());
    say({ schema: ASSURANCE_SCHEMA, claims: published });
    return;
  }
  if (command === 'claims') {
    const claims = await withLedger(ledger => ledger.claims());
    say({ schema: ASSURANCE_SCHEMA, claims });
    return;
  }
  if (command === 'objectives') {
    const objectives = await withLedger(ledger => ledger.objectives());
    say({ schema: ASSURANCE_SCHEMA, objectives });
    return;
  }
  if (command === 'publish') {
    // The document is rendered twice.
    //
    // The first pass writes a document that describes a run in which the
    // published-ledger check had not yet passed, because the document it
    // compared against was the previous one. The second pass renders against
    // the document the first pass wrote, so the states it publishes are the
    // states of the document that is actually in the tree.
    const target = join(REPOSITORY_ROOT, 'docs', 'honesty-ledger.md');
    let document = '';
    for (let pass = 0; pass < 2; pass += 1) {
      document = await buildPublishedLedger({
        checks: assuranceSuite(),
        claims: assuranceClaims(),
        objectives: assuranceObjectiveClaims(),
        scope: scope()
      });
      writeFileSync(target, document);
    }
    say({ schema: HONESTY_PUBLISHER_SCHEMA, path: target, bytes: document.length });
    return;
  }
  if (command === 'verify') {
    const verified = await withLedger(ledger => ledger.verify());
    say({ schema: ASSURANCE_SCHEMA, ...verified });
    if (!verified.valid) process.exitCode = 2;
    return;
  }
  if (command === 'catalog') {
    const checks = assuranceSuite().map(check => ({ id: check.id, kind: check.kind, description: check.description }));
    say({
      schema: ASSURANCE_SCHEMA,
      checks,
      objectives: assuranceObjectiveClaims(),
      checkKinds: ASSURANCE_CHECK_KINDS,
      claimKinds: CLAIM_KINDS,
      claimStates: CLAIM_STATES,
      manualGate: MANUAL_GATE,
      refusals: ASSURANCE_REFUSALS
    });
    return;
  }
  deny('INVALID_ASSURANCE_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'ASSURANCE_COMMAND_FAILED'); process.exitCode = 1; }
