// The identity plane of a mission.
//
// Until now the repository had several ways of naming the same thing. A
// principal was verified in one module and its scope was re-derived, by hand,
// in three others. A mission was an objective id in the durable queue, a
// contract id in the governed runtime, a ledger key in the cost ledger and a
// free-form field inside an audit payload. The result was a system in which
// every subsystem was individually correct and no two subsystems could be
// joined back to the same mission.
//
// This module is the join. It holds:
//
//   * one derivation of scope from a verified principal, so that a caller can
//     never widen the actor or the tenant it operates under;
//   * one canonical mission record, which binds a mission id to an identity
//     and to the ids of the subsystems that carry it;
//   * one reconciliation between the money the gateway spent and the money the
//     ledger settled, so a model call that cost money can never disappear
//     from the books.
//
// What this does not close: a canonical id is a naming convention enforced by
// code, not a distributed transaction. Two subsystems on two hosts can still
// disagree about whether a mission id exists until they are joined, and this
// module does not provide a cross-host consensus for that.
const deny=code=>{throw Error(code);};
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const missionIdOK=v=>typeof v==='string'&&v.length>=1&&v.length<=64&&/^[A-Za-z0-9_-]+$/.test(v);

// The single derivation of scope from a verified principal.
//
// Every scoped subsystem in this repository keys its storage on
// `{actor,tenant}`. That pair is never taken from a caller: it comes from a
// principal that an operator signed, and it is derived here so that the
// derivation cannot drift between modules.
export function scopeFromPrincipal(principal){
  if(!principal||typeof principal!=='object')deny('INVALID_PRINCIPAL');
  if(typeof principal.subject!=='string'||!label(principal.subject))deny('INVALID_PRINCIPAL');
  if(typeof principal.tenant!=='string'||!label(principal.tenant))deny('INVALID_PRINCIPAL');
  return Object.freeze({actor:principal.subject,tenant:principal.tenant});
}

// The canonical mission record.
//
// A mission is one identity acting on one mission id. The record is the thing
// every subsystem can be joined on: the queue's objective id, the governed
// contract's mission id, the cost ledger's mission id, the gateway's call
// mission id and the audit chain's mission column all carry the same value.
//
// When a principal is supplied the scope is derived from it and the caller's
// scope is ignored, because a record that mixes the two would be a record
// nobody can trust.
export function createMissionIdentity({principal,scope,missionId,objectiveId=null,runId=null}={}){
  if(!missionIdOK(missionId))deny('INVALID_MISSION_ID');
  if(objectiveId!==null&&!missionIdOK(objectiveId))deny('INVALID_MISSION_ID');
  if(runId!==null&&!missionIdOK(runId))deny('INVALID_MISSION_ID');
  let resolved;
  if(principal!==undefined&&principal!==null)resolved=scopeFromPrincipal(principal);
  else{
   if(!scope||typeof scope!=='object')deny('INVALID_MISSION_SCOPE');
   if(!label(scope.actor)||!label(scope.tenant))deny('INVALID_MISSION_SCOPE');
   resolved=Object.freeze({actor:scope.actor,tenant:scope.tenant});
  }
  return Object.freeze({
   missionId,
   principalId:principal&&typeof principal.tokenId==='string'?principal.tokenId:null,
   actor:resolved.actor,
   tenant:resolved.tenant,
   objectiveId:objectiveId===null?missionId:objectiveId,
   runId:runId===null?missionId:runId
  });
}

// Join the two books of a mission.
//
// The gateway knows what the model calls cost. The ledger knows what the
// mission was charged. Before this existed the two were unrelated, so a
// gateway call could spend money that appeared in no mission ledger at all.
// The reconciliation compares them and refuses to call a mission settled
// while the two disagree.
//
// The comparison is exact, in integer micro-USD: a difference of one
// micro-dollar is a difference.
export function reconcileMissionCost({ledger,gateway,scope,missionId}={}){
  if(!ledger||typeof ledger.state!=='function')deny('INVALID_LEDGER');
  if(!gateway||typeof gateway.missionSpend!=='function')deny('INVALID_GATEWAY');
  if(!scope||!label(scope.actor)||!label(scope.tenant))deny('INVALID_MISSION_SCOPE');
  if(!missionIdOK(missionId))deny('INVALID_MISSION_ID');
  const mission=ledger.state(scope,missionId);
  const ledgerSettledMicro=mission?mission.settledMicro:0;
  const gatewaySpentMicro=gateway.missionSpend(missionId);
  const differenceMicro=ledgerSettledMicro-gatewaySpentMicro;
  return Object.freeze({
   missionId,
   ledgerSettledMicro,
   gatewaySpentMicro,
   differenceMicro,
   // A mission that never opened is not reconciled: there is nothing to
   // reconcile against, and reporting zero equal to zero would be a claim
   // about a mission that does not exist.
   reconciled:mission!==null&&differenceMicro===0,
   missionOpen:mission!==null,
   missionState:mission?mission.state:null
  });
}

// The canonical mission id of a durable objective.
//
// The durable queue's objective id is the id that the queue, the supervisor,
// the checkpoints and the scheduler already agree on, so it is the natural
// canonical id. This function exists so that the choice is stated in one
// place rather than assumed in each.
export function canonicalMissionIdFor(objectiveId){
  if(!missionIdOK(objectiveId))deny('INVALID_MISSION_ID');
  return objectiveId;
}
export {missionIdOK};
