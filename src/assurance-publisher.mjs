import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAssuranceLedger } from './assurance-registry.mjs';

// The honesty ledger publisher.
//
// The public honesty ledger is a document, and a document that is written by
// hand drifts from the record it claims to describe. So the ledger is
// rendered: the publisher takes the published ledger and the gates that ran
// and produces the document, and the assurance suite compares that document
// with the one in the repository.
//
// The rendering is deterministic. It carries no timestamp and no wall-clock,
// so the same record always produces the same document, and a difference
// between the document and the record is a real difference rather than a
// time-of-day.
//
// The document also has to be readable by a machine, because the check that
// compares it with the record parses it rather than trusting it. Every row
// carries the id of the thing it describes, and the parser below reads the
// rows back out — so a hand-edited document that names a claim the record
// does not hold is detected rather than believed.
//
// What this does not close, and it is in the evidence as well: the publisher
// renders the record it is given and does not judge it, so a record that
// claims too much is rendered faithfully; the comparison is against one
// document in one tree, so a ledger published somewhere else is not checked
// by this repository; the states in the document come from one run and say
// nothing about what happened since; the scope is a caller-supplied label
// and not an authenticated person; this is a local rehearsal with one SQLite
// file in one process; no model was called, no hosted candidate was run and
// no external channel was contacted.
export const HONESTY_PUBLISHER_SCHEMA = 'eternyx-honesty-publisher-v1';

// The fixed part of the document: what a reader is told about how to read
// it, and what the ledger does not close.
const READING = [
  '## How to read this',
  '',
  '- `closed` means the gate ran and passed. It does not mean the limitation is',
  '  gone: the gate is what shows the limitation is not being exhibited right',
  '  now.',
  '- `open` means the gate did not prove anything, or proved it is still true.',
  '- `permanent` means no machine here can close it.',
  '- `upheld` means the capability is currently demonstrated.',
  '- `held` means the objective is currently kept by the gate behind it.',
  '- `broken` means the gate ran and failed.',
  '- `unproven` means the gate has not run.',
  ''
].join('\n');

const LIMITS = [
  '## What this does not close',
  '',
  '- These states come from one local run in one process. They are not a',
  '  continuous measurement and they say nothing about what happened since.',
  '- The gates check what they check. A limitation that is closed was closed',
  '  against the corpus and the surface the gate names, and it may be',
  '  exhibited by a different input tomorrow.',
  '- The hosted-model drift gate was skipped, so nothing here says a hosted',
  '  model behaves as it used to. The model-drift comparison that did run',
  '  compared the recorded verdicts against the recorded baseline and called',
  '  no model.',
  '- The check implementations are code in this tree. The registry cannot tell',
  '  a real check from a check that asserts success.',
  '- The scope is a caller-supplied label and not an authenticated person.',
  '- The ledger is tamper-evident and not tamper-proof: an edit is detected',
  '  and refused, not prevented.',
  '- This document is rendered from the record in this repository. A ledger',
  '  published somewhere else is not checked by this repository.',
  '- No model was called, no hosted candidate was run and no external channel',
  '  was contacted. Nothing in this ledger was checked against the outside',
  '  world.'
].join('\n');

// The sections of the document, in the order they appear.
export const LEDGER_SECTIONS = Object.freeze(['The limitations', 'The capabilities', 'The objectives', 'The gates']);

function cell(value) {
  return String(value).replace(/\\?\|/g, '\\|').replace(/\n/g, ' ');
}

// Split a markdown table row into its cells.
//
// A cell may hold an escaped pipe, so the split follows the escapes rather
// than the pipe, and the escaped pipe is put back as a plain pipe.
function splitRow(line) {
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let current = '';
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character === '\\' && body[index + 1] === '|') { current += '|'; index += 1; continue; }
    if (character === '|') { cells.push(current.trim()); current = ''; continue; }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}

function table(lines, heading, headers, rows) {
  lines.push('## ' + heading);
  lines.push('');
  lines.push('| ' + headers.join(' | ') + ' |');
  lines.push('| ' + headers.map(() => '---').join(' | ') + ' |');
  for (const row of rows) lines.push('| ' + row.join(' | ') + ' |');
  lines.push('');
}

// Render the document.
//
// The claims and the gates are rendered as they were published, in the order
// the registry published them, so the document is a view of the record and
// not a re-description of it.
export function renderHonestyLedger({ claims = [], objectives = [], gates = [] } = {}) {
  const limitations = claims.filter(claim => claim.kind === 'limitation');
  const capabilities = claims.filter(claim => claim.kind === 'capability');
  const lines = [];
  lines.push('# The public honesty ledger');
  lines.push('');
  lines.push('This is what this system claims about itself, and what is behind each claim.');
  lines.push('');
  lines.push('Every line names the gate that would uphold it or show it is still true. The');
  lines.push('states here are the states the last local run produced — they are derived from');
  lines.push('that run, not written by hand, and the registry refuses to publish a state the');
  lines.push('record does not support.');
  lines.push('');
  lines.push('The registry that publishes this is `src/assurance-registry.mjs`; the claims');
  lines.push('themselves are `src/assurance-claims.mjs`; the objectives are');
  lines.push('`src/assurance-objectives.mjs`; the gates are `src/assurance-suite.mjs`; and this');
  lines.push('document is rendered by `src/assurance-publisher.mjs` and checked against the');
  lines.push('record by the suite.');
  lines.push('');
  table(lines, 'The limitations', ['Id', 'Claim', 'Gate', 'State', 'Gate state'], limitations.map(claim => [cell(claim.id), cell(claim.statement), '`' + cell(claim.gate) + '`', cell(claim.state), cell(claim.gateState)]));
  table(lines, 'The capabilities', ['Id', 'Claim', 'Gate', 'State', 'Gate state'], capabilities.map(claim => [cell(claim.id), cell(claim.statement), '`' + cell(claim.gate) + '`', cell(claim.state), cell(claim.gateState)]));
  table(lines, 'The objectives', ['Id', 'Objective', 'Gate', 'State', 'Gate state'], objectives.map(objective => [cell(objective.id), cell(objective.statement), '`' + cell(objective.gate) + '`', cell(objective.state), cell(objective.gateState)]));
  table(lines, 'The gates', ['Gate', 'Kind', 'State'], gates.map(gate => ['`' + cell(gate.id) + '`', cell(gate.kind), cell(gate.state)]));
  lines.push(READING);
  lines.push(LIMITS);
  return lines.join('\n') + '\n';
}

// Build the document from a real run.
//
// The document is rendered from a ledger that actually ran the gates, in a
// temporary store that is thrown away, so the states in the document are the
// states the run produced rather than states someone typed.
//
// What this does not close: the store is one SQLite file in one process and
// the run is one run, so the document describes a moment rather than a
// standing condition; no model was called and no external channel was
// contacted.
export async function buildPublishedLedger({ checks = [], claims = [], objectives = [], scope = { actor: 'local-operator', tenant: 'local' } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-honesty-publisher-'));
  let ledger = null;
  try {
    ledger = openAssuranceLedger(join(root, 'ledger.db'), { mode: 'local-rehearsal', scope, checks, claims, objectives });
    await ledger.run();
    const entries = ledger.ledger();
    return renderHonestyLedger({
      claims: entries.filter(entry => entry.kind !== 'objective'),
      objectives: entries.filter(entry => entry.kind === 'objective'),
      gates: ledger.gates()
    });
  } finally {
    if (ledger) ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// Read the document back.
//
// The rows are read out of the document as written, with the section they
// were found in, so a caller can compare what the document says with what
// the record holds. A document that cannot be read yields no rows rather
// than a guess.
export function parseHonestyLedger(document) {
  const parsed = { limitations: [], capabilities: [], objectives: [], gates: [] };
  if (typeof document !== 'string') return parsed;
  let section = null;
  let header = true;
  for (const line of document.split('\n')) {
    if (line.startsWith('## ')) {
      const heading = line.slice(3).trim();
      section = LEDGER_SECTIONS.includes(heading) ? heading : null;
      header = true;
      continue;
    }
    if (section === null) continue;
    if (!line.trim().startsWith('|')) { header = true; continue; }
    const cells = splitRow(line);
    if (header) { header = false; continue; }
    if (cells.length > 0 && cells.every(value => /^-+$/.test(value))) continue;
    if (section === 'The gates') {
      parsed.gates.push({ id: cells[0] ?? '', kind: cells[1] ?? '', state: cells[2] ?? '' });
      continue;
    }
    const entry = { id: cells[0] ?? '', statement: cells[1] ?? '', gate: (cells[2] ?? '').replace(/^`|`$/g, ''), state: cells[3] ?? '', gateState: cells[4] ?? '' };
    if (section === 'The limitations') parsed.limitations.push(entry);
    else if (section === 'The capabilities') parsed.capabilities.push(entry);
    else parsed.objectives.push(entry);
  }
  return parsed;
}
