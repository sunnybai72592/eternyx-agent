// The hosted reconciliation.
//
// Two records of the same money: the ledger's own settlement, and the mission
// plane's charges. They are written by different code, for different reasons,
// and nothing in the database forces them to agree. This module is the
// comparison, and it says plainly when they do not.
//
// The local comparison lives in `src/mission-identity.mjs`
// (`reconcileMissionCost`) and compares the ledger against a gateway's own
// record of what it spent. This one compares the ledger against the mission
// plane's charges, which are a hosted record written by the mission that ran
// the work.
//
// What this does not close: a reconciliation is a comparison, not a repair. It
// does not make the two records agree, it does not say which of them is
// right, and it does not refund or re-charge anything. A difference here is a
// finding for an operator, not an action. It also does not compare against a
// provider's bill: the settled amount is what the agent claimed, so a drift
// between that claim and an invoice is outside this comparison entirely.

const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const missionIdOK = v =>
  typeof v === 'string' && v.length >= 1 && v.length <= 64 && /^[A-Za-z0-9_-]+$/.test(v);

export async function reconcileHostedCost({ ledger, missionStore, scope, missionId } = {}) {
  if (!ledger || typeof ledger.state !== 'function') deny('INVALID_LEDGER');
  if (!missionStore || typeof missionStore.chargedMicro !== 'function') deny('INVALID_MISSION_STORE');
  if (!scope || !label(scope.actor) || !label(scope.tenant)) deny('INVALID_MISSION_SCOPE');
  if (!missionIdOK(missionId)) deny('INVALID_MISSION_ID');

  const mission = await ledger.state(scope, missionId);
  const ledgerSettledMicro = mission ? mission.settledMicro : 0;
  const missionChargedMicro = await missionStore.chargedMicro(scope, missionId);
  const differenceMicro = ledgerSettledMicro - missionChargedMicro;

  return Object.freeze({
    missionId,
    ledgerSettledMicro,
    missionChargedMicro,
    differenceMicro,
    // A mission that never opened is not reconciled: there is nothing to
    // reconcile against, and reporting zero equal to zero would be a claim
    // about a mission that does not exist.
    reconciled: mission !== null && differenceMicro === 0,
    missionOpen: mission !== null,
    missionState: mission ? mission.state : null
  });
}
