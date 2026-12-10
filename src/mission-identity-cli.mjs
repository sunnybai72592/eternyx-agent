import { openInferenceGateway } from './inference-gateway.mjs';
import { openCostLedger } from './cost-ledger.mjs';
import { reconcileMissionCost } from './mission-identity.mjs';

// Operator CLI for mission identity.
//
// This surface reads. It never opens a mission, never charges a ledger and
// never dispatches a model call: those are reviewed actions taken by the
// runtime, not by a shell.
//
//   missions              every mission in the scope's ledger, with its spend
//   reconcile <mission>   join the gateway's money to the ledger's books
//   calls <mission>       the calls that belong to one mission
//
// The paths come from ETERNYX_INFERENCE_GATEWAY_PATH and
// ETERNYX_COST_LEDGER_PATH. The scope is the operator's own scope, which
// matches the scope the stores were opened under.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/mission-identity-cli.mjs missions | reconcile <mission> | calls <mission>';
const missionIdOK = value => typeof value === 'string' && value.length >= 1 && value.length <= 64 && /^[A-Za-z0-9_-]+$/.test(value);

const scope = { actor: 'local-operator', tenant: 'local' };

function paths() {
  const gateway = process.env.ETERNYX_INFERENCE_GATEWAY_PATH;
  const ledger = process.env.ETERNYX_COST_LEDGER_PATH;
  if (typeof gateway !== 'string' || gateway.length === 0) deny('GATEWAY_PATH_REQUIRED');
  if (typeof ledger !== 'string' || ledger.length === 0) deny('LEDGER_PATH_REQUIRED');
  return { gateway, ledger };
}

function main([command, mission, ...extra]) {
  if ((!command || command === '--help') && mission === undefined) { console.log(usage); return; }
  if (extra.length) deny('INVALID_MISSION_IDENTITY_COMMAND');
  if (!['missions', 'reconcile', 'calls'].includes(command)) deny('INVALID_MISSION_IDENTITY_COMMAND');
  if (command === 'missions') { if (mission !== undefined) deny('INVALID_MISSION_IDENTITY_COMMAND'); }
  else if (!missionIdOK(mission)) deny('INVALID_MISSION_ID');
  if (process.platform !== 'win32') process.umask(0o077);

  const { gateway: gatewayPath, ledger: ledgerPath } = paths();
  const ledger = openCostLedger(ledgerPath, {});
  const gateway = openInferenceGateway(gatewayPath, { mode: 'offline-review', scope });
  try {
    if (command === 'missions') {
      const missions = ledger.missions(scope).map(entry => ({
        missionId: entry.missionId,
        settledMicro: entry.settledMicro,
        reservedMicro: entry.reservedMicro,
        gatewaySpentMicro: gateway.missionSpend(entry.missionId),
        state: entry.state,
        withinCeiling: entry.withinCeiling
      }));
      say({ schema: 'eternyx-mission-identity-missions-v1', scope, missions });
      return;
    }
    if (command === 'calls') {
      say({ schema: 'eternyx-mission-identity-calls-v1', missionId: mission, calls: gateway.missionCalls(mission) });
      return;
    }
    const report = reconcileMissionCost({ ledger, gateway, scope, missionId: mission });
    say({ schema: 'eternyx-mission-identity-reconciliation-v1', ...report });
    if (!report.reconciled) process.exitCode = 2;
  } finally {
    gateway.close();
    ledger.close();
  }
}

try { main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'MISSION_IDENTITY_COMMAND_FAILED'); process.exitCode = 1; }
