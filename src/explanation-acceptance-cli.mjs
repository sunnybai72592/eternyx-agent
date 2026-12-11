// Operator CLI for the decision explanation acceptance.
//
//   run      run the acceptance that measures how an explanation is assembled
//            from the chain rather than narrated by a model
//   catalog  show the entry roles and the questions this surface answers and
//            refuses
//
// The acceptance reaches no network, consults no model and contacts no
// external channel. The report says so rather than implying otherwise.
import { acceptExplanationEndToEnd, runExplanationAcceptance } from './explanation-acceptance.mjs';
import { openAuditChain } from './audit-chain.mjs';
import { openDecisionExplanation, DECISION_EXPLANATION_SCHEMA, ENTRY_ROLES, ANSWERABLE_QUESTIONS, REFUSED_QUESTIONS } from './decision-explanation.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/explanation-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_EXPLANATION_COMMAND');
    const report = await acceptExplanationEndToEnd();
    say(report);
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_EXPLANATION_COMMAND');
    // The catalog is read from a throwaway chain: it describes what this
    // surface would answer, and it never touches a live one.
    const root = mkdtempSync(join(tmpdir(), 'eternyx-explanation-catalog-'));
    const path = join(root, 'catalog.db');
    let chain = null;
    let body;
    try {
      chain = openAuditChain(path, { key: Buffer.from('explanation-catalog-key-0123456789abcdef', 'utf8'), clock: () => 1700000000000 });
      const explanation = openDecisionExplanation(chain, { mode: 'local-rehearsal' });
      body = {
        schema: DECISION_EXPLANATION_SCHEMA,
        entryRoles: ENTRY_ROLES,
        answerableQuestions: ANSWERABLE_QUESTIONS,
        refusedQuestions: REFUSED_QUESTIONS,
        decisions: explanation.trace({ missionId: 'catalog-mission' }).decisions.length,
        chain: chain.verify(),
        evidence: explanation.evidence()
      };
    } catch (error) {
      body = { refusal: error instanceof Error ? error.message : String(error) };
    } finally {
      if (chain) chain.close();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* the catalog directory is temporary */ }
    }
    say(body);
    return;
  }
  deny('INVALID_EXPLANATION_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'EXPLANATION_COMMAND_FAILED'); process.exitCode = 1; }
