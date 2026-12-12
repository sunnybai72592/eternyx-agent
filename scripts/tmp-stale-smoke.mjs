import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMandateHost } from '../src/mandate-host.mjs';
import { openStaleMandateSurface, RE_ENGAGEMENT_CONSENT } from '../src/stale-mandate.mjs';
import { CONTINUOUS_LEVELS } from '../src/autonomy-supervisor.mjs';

const scope = { actor: 'watcher-operator', tenant: 'local' };
const root = mkdtempSync(join(tmpdir(), 'eternyx-stale-smoke-'));
const clock = { t: 1700000000000 };
const now = () => clock.t;

const host = openMandateHost({
  supervisorPath: join(root, 'supervisor.db'),
  ledgerPath: join(root, 'ledger.db'),
  escalationPath: join(root, 'escalation.db'),
  scope,
  hostId: 'host-a',
  clock: now,
  maxSlots: 1
});

const installed = host.supervisor.install({
  mandate: {
    mandateId: 'mission-alpha',
    objective: 'drain the queue',
    level: CONTINUOUS_LEVELS[0],
    authorizedTools: ['reader'],
    maxCycles: 10,
    maxExecutions: 50,
    maxDurationMs: 600000,
    productionAccess: false,
    externalTransactions: false
  },
  principal: { level: 5 }
});
host.supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
host.sync();
host.acquire();

console.log('supervisor list:', JSON.stringify(host.supervisor.list().map(m => ({ id: m.id, mandateId: m.mandate.mandateId, state: m.state })), null, 1));
console.log('ledger mandates:', JSON.stringify(host.ledger.mandates(), null, 1));

const surface = openStaleMandateSurface(join(root, 'stale.db'), {
  mode: 'local-rehearsal',
  scope,
  clock: now,
  quietWindowMs: 1000,
  operatorKey: 'operator-key-for-the-watch',
  sources: { supervisor: host.supervisor, ledger: host.ledger, escalations: host.surface }
});

let assessment = surface.assess();
console.log('assessment (fresh):', JSON.stringify(assessment.mandates, null, 1));

clock.t += 5000;
assessment = surface.assess();
console.log('assessment (quiet):', JSON.stringify(assessment.mandates, null, 1));
console.log('stale:', JSON.stringify(assessment.stale));

const engaged = surface.engage({ consent: RE_ENGAGEMENT_CONSENT, mandateId: 'mission-alpha' });
console.log('engaged:', JSON.stringify(engaged, null, 1));

console.log('pending:', JSON.stringify(surface.pending(), null, 1));
console.log('evidence:', JSON.stringify(surface.evidence(), null, 1));
console.log('verify:', JSON.stringify(surface.verify(), null, 1));

host.close();
surface.close();
rmSync(root, { recursive: true, force: true });
