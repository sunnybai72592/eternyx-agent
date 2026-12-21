import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanForCredentials, containsCredential, describeFinding } from '../src/secret-scan.mjs';
import { runSecretsAndTransportDrill, SECRETS_AND_TRANSPORT_DRILL_SCHEMA } from '../src/secrets-and-transport-drill.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

// The synthetic credential is assembled at run time. A scanner must find the
// value when it is written down, and the repository must not contain the
// value written down.
const credential = () => 'Zq7mTn4p' + 'Lx2vRk9w' + 'Bv3cHs6d';

test('the scanner finds a credential that is written down', () => {
  const value = credential();
  const result = scanForCredentials('const apiKey = "' + value + '";', { label: 'fixture.mjs' });
  assert.equal(result.findings.length > 0, true);
  assert.equal(result.schema, 'eternyx-secret-scan-v1');
});

test('a finding names the rule and the place, and never the value', () => {
  const value = credential();
  const result = scanForCredentials('const apiKey = "' + value + '";', { label: 'fixture.mjs' });
  const finding = result.findings[0];
  assert.equal(typeof finding.rule, 'string');
  assert.equal(typeof finding.kind, 'string');
  assert.equal(finding.label, 'fixture.mjs');
  assert.equal(finding.line, 1);
  assert.equal(typeof finding.column, 'number');
  assert.equal(JSON.stringify(result).includes(value), false);
  assert.equal(describeFinding(finding).includes(value), false);
});

test('the scanner is quiet about ordinary text and about deliberate fixtures', () => {
  assert.equal(containsCredential('the service answers /api/health with a request id'), false);
  assert.equal(containsCredential('const password = "a-short-word";'), false);
  assert.equal(containsCredential('const token = "WRONG_PASSWORD_VALUE_9";'), false);
  assert.equal(containsCredential('const apiKey = "operator-key-1234";'), false);
  assert.equal(containsCredential('Authorization: Bearer operator-secret-key-1234'), false);
  assert.equal(containsCredential('postgres://user:secret@db.example.test:5432/agent'), false);
});

test('the scanner finds the shapes a credential is written in', () => {
  const value = credential();
  assert.equal(containsCredential('postgres://agent:' + value + '@db.example.test:5432/agent'), true);
  assert.equal(containsCredential('Authorization: Bearer ' + value), true);
  assert.equal(containsCredential('-----BEGIN RSA ' + 'PRIVATE KEY-----'), true);
  // The token is assembled here so the repository does not carry it.
  const token = 'eyJhbGciOiJIUzI1NiJ9' + '.eyJzdWIiOiIxMjM0NTY3ODkwIn0' + '.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  assert.equal(containsCredential(token), true);
  assert.equal(containsCredential('ghp_' + 'aB3dEfGh1JkLmNoPqRsTuVwXyZ0123456789'), true);
});

test('the drill passes on this repository and names what it read', async () => {
  const report = await runSecretsAndTransportDrill({ root });
  assert.equal(report.schema, SECRETS_AND_TRANSPORT_DRILL_SCHEMA);
  assert.equal(report.status, 'passed');
  for (const [name, value] of Object.entries(report.controls)) {
    assert.equal(value, true, name);
  }
  assert.equal(report.evidence.scanner.trackedFiles.files > 100, true);
  assert.equal(report.evidence.scanner.trackedFiles.findings.length, 0);
  assert.equal(report.evidence.scanner.buildContext.policyPresent, true);
  assert.equal(report.evidence.scanner.buildContext.findings.length, 0);
  assert.equal(report.evidence.scanner.buildContext.secretFilesIncluded.length, 0);
  assert.equal(report.evidence.scanner.publishedArtifact.clean, true);
  assert.equal(report.evidence.scanner.publishedArtifact.files > 0, true);
  assert.equal(report.evidence.logs.loggerRan, true);
  assert.equal(report.evidence.logs.requestsLogged > 0, true);
  assert.equal(report.evidence.logs.credentialAbsent, true);
  assert.equal(report.evidence.logs.pathCarriesNoQuery, true);
  assert.equal(report.evidence.inbound.foreignStatus, 403);
  assert.equal(report.evidence.inbound.ownStatus, 200);
  assert.equal(report.evidence.transport.hostedProvider.code, 'HOSTED_TRANSPORT_REQUIRES_HTTPS');
  assert.equal(report.evidence.transport.channelDelivery.code, 'CHANNEL_REQUIRES_HTTPS');
  assert.equal(report.evidence.transport.auditSink.code, 'AUDIT_SINK_REQUIRES_HTTPS');
});

test('the drill report carries no credential and names what it does not close', async () => {
  const report = await runSecretsAndTransportDrill({ root });
  assert.match(report.whatThisDoesNotClose, /What this does not close/);
  assert.equal(JSON.stringify(report).includes(credential()), false);
  assert.equal(report.identityKeying.provedHere, false);
  assert.equal(report.identityKeying.proofsNamedInTheReleaseGate.length > 0, true);
});

test('the drill fails when a credential is in a file, and it is not turned into a skip', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-secret-negative-'));
  try {
    const value = credential();
    writeFileSync(join(directory, 'leaked.mjs'), 'const apiKey = "' + value + '";\n');
    const report = await runSecretsAndTransportDrill({ root: directory });
    assert.equal(report.status, 'failed');
    assert.equal(report.controls.trackedFilesClean, false);
    assert.equal(report.controls.scannerFindsASyntheticCredential, true);
    assert.equal(report.evidence.scanner.trackedFiles.findings.length > 0, true);
    // The finding names the file and the line, and not the value.
    assert.equal(JSON.stringify(report).includes(value), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the command line runs the drill and writes the evidence', () => {
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-secret-cli-'));
  try {
    const target = join(directory, 'evidence.json');
    const output = execFileSync(process.execPath, ['src/secrets-and-transport-cli.mjs', '--out', target], {
      cwd: root,
      encoding: 'utf8'
    });
    assert.match(output, /Evidence written to/);
    const report = JSON.parse(output.slice(output.indexOf('{')));
    assert.equal(report.status, 'passed');
    assert.equal(report.schema, SECRETS_AND_TRANSPORT_DRILL_SCHEMA);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
