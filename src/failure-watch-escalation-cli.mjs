#!/usr/bin/env node
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openEscalationPage} from './failure-watch-escalation.mjs';

const args = process.argv.slice(2);
const value = name => {
  const found = args.find(argument => argument.startsWith('--' + name + '='));
  return found === undefined ? null : found.slice(name.length + 3);
};

const scope = {actor: 'failure-watch', tenant: 'local'};
const mode = value('mode') ?? 'local-rehearsal';
const requested = value('path');
const dir = requested === null ? mkdtempSync(join(tmpdir(), 'eternyx-failure-watch-escalation-')) : null;
const path = requested ?? join(dir, 'escalation.sqlite');

let opened = null;
try {
  opened = openEscalationPage({path, mode, scope});
  const page = await opened.route.page({
    sloId: 'lease.exclusivity',
    kind: 'silent',
    cause: {code: 'SUBSYSTEM_SILENT', subsystem: 'hosted-lease', detail: 'the configured store is not present on disk'},
    traceId: 'trace-rehearsal',
    incident: {id: 'incident-rehearsal'},
    attempt: 1,
    measurement: {value: null, target: null}
  });
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-failure-watch-escalation-cli-v1',
    status: 'passed',
    mode,
    path,
    page: {
      delivered: page.delivered,
      escalationId: page.escalationId,
      escalationState: page.escalationState,
      occurrences: page.occurrences,
      route: page.route,
      evidence: page.evidence
    },
    chain: opened.surface.verify(),
    surface: opened.surface.evidence(),
    whatThisDoesNotClose: 'What this does not close: this rehearsal raises one page on a local surface whose transport writes into a local outbox, so nobody was contacted. It does not page a pager, and it does not close any escalation: closing one is a decision a human makes.'
  }, null, 2) + '\n');
} catch (error) {
  process.stdout.write(JSON.stringify({
    schema: 'eternyx-failure-watch-escalation-cli-v1',
    status: 'failed',
    reason: error instanceof Error ? error.message : String(error)
  }, null, 2) + '\n');
  process.exitCode = 1;
} finally {
  if (opened !== null) {
    try { opened.close(); } catch { /* already closed */ }
  }
  if (dir !== null) rmSync(dir, {recursive: true, force: true});
}
