import { openObservability, SLOS } from './observability.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Operator CLI for the service levels and the incident record.
//
//   slos                  every objective with its target and window
//   record <slo> <value>   record a measurement against an objective
//   budget [slo]          the error budget and burn rate for one or all
//   alerts                the objectives that are breached or burning too fast
//   report                one screen: objectives, alerts and open incidents
//   declare <slo> <severity> <title>
//   acknowledge <id>      take ownership of an incident
//   note <id> <text>      add a line to the incident timeline
//   mitigate <id>         record that the incident was mitigated
//   resolve <id>          resolve, only if the objective is measurably back
//   incidents [state]     the incident list
//   timeline <id>         the hash-chained timeline of one incident
//   verify                recompute the incident chain
//
// The path comes from ETERNYX_OBSERVABILITY_PATH.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/observability-cli.mjs slos | record <slo> <value> | budget [slo] | alerts | report | declare <slo> <severity> <title> | acknowledge <id> | note <id> <text> | mitigate <id> | resolve <id> | incidents [state] | timeline <id> | verify';

function open() {
  const path = process.env.ETERNYX_OBSERVABILITY_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('OBSERVABILITY_PATH_REQUIRED');
  return openObservability(path, { mode: 'offline-rehearsal' });
}

function main([command, ...rest]) {
  if (!command || command === '--help') { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);
  const store = open();
  try {
    if (command === 'slos') { if (rest.length) deny('INVALID_OBSERVABILITY_COMMAND'); say(SLOS); return; }
    if (command === 'record') {
      if (rest.length !== 2) deny('INVALID_OBSERVABILITY_COMMAND');
      const value = Number(rest[1]);
      if (!Number.isFinite(value)) deny('INVALID_MEASUREMENT_VALUE');
      say(store.record(rest[0], value));
      return;
    }
    if (command === 'budget') {
      if (rest.length > 1) deny('INVALID_OBSERVABILITY_COMMAND');
      if (rest.length === 1) { say(store.budget(rest[0])); return; }
      say(SLOS.map(slo => store.budget(slo.id)));
      return;
    }
    if (command === 'alerts') { if (rest.length) deny('INVALID_OBSERVABILITY_COMMAND'); say(store.alerts()); return; }
    if (command === 'report') { if (rest.length) deny('INVALID_OBSERVABILITY_COMMAND'); say(store.report()); return; }
    if (command === 'declare') {
      if (rest.length !== 3) deny('INVALID_OBSERVABILITY_COMMAND');
      say(store.declare({ sloId: rest[0], severity: rest[1], title: rest[2] }));
      return;
    }
    if (command === 'acknowledge') { if (rest.length !== 1) deny('INVALID_OBSERVABILITY_COMMAND'); say(store.acknowledge(rest[0])); return; }
    if (command === 'note') { if (rest.length !== 2) deny('INVALID_OBSERVABILITY_COMMAND'); say(store.note(rest[0], rest[1])); return; }
    if (command === 'mitigate') { if (rest.length !== 1) deny('INVALID_OBSERVABILITY_COMMAND'); say(store.mitigate(rest[0])); return; }
    if (command === 'resolve') { if (rest.length !== 1) deny('INVALID_OBSERVABILITY_COMMAND'); say(store.resolve(rest[0])); return; }
    if (command === 'incidents') { if (rest.length > 1) deny('INVALID_OBSERVABILITY_COMMAND'); say(store.incidents(rest.length ? { state: rest[0] } : {})); return; }
    if (command === 'timeline') { if (rest.length !== 1) deny('INVALID_OBSERVABILITY_COMMAND'); say(store.timeline(rest[0])); return; }
    if (command === 'verify') { if (rest.length) deny('INVALID_OBSERVABILITY_COMMAND'); say(store.verify()); return; }
    deny('INVALID_OBSERVABILITY_COMMAND');
  } finally { store.close(); }
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'OBSERVABILITY_COMMAND_FAILED'); process.exitCode = 1; }
