import {createGuardedContext,createContextScreener} from './guarded-context.mjs';
import { createHash } from 'node:crypto';
import { toolCatalog, toolInputValid, runVerifiedTool } from './core.mjs';
import { buildRequest, toolDefinitions, toolResultMessage, snapshotTurn, assistantCallMessage } from './model-protocol.mjs';

// The boundary this module owns.
//
// The tool result is outside the trust root the moment it is produced, and
// this is the only place it may enter a model's context. The declaration is
// read by the boundary registry, which fails closed when a model-facing
// module does not declare one.
export const MODEL_BOUNDARY = Object.freeze({
  id: 'agent-loop.tool-result',
  kind: 'tool result',
  screening: 'guarded-context',
  delegates: null,
  note: 'Every tool result is screened by the guard before it reaches a model.'
});


// The agent loop.
//
// This is the first module in the repository where a model drives execution.
// The loop is deliberately small and deliberately strict:
//
//   propose -> validate -> authorize -> execute -> verify -> observe -> repeat
//
// Every arrow is a real gate. The model proposes a tool call. The registry
// validates the arguments. The sentinel authorizes that exact call. The
// registry runs it and re-verifies the output. Only then is the result shown
// back to the model.
//
// What the loop deliberately does NOT do:
//  - It does not let the model define a tool. Tools come from the private
//    registry; the model only ever sees a description of them.
//  - It does not let the model skip a step. There is no path from a model
//    response to an execution that does not pass through the authorizer.
//  - It does not let the model widen scope. A denied proposal is reported
//    back as a refusal and the model continues; it never escalates.
//  - It does not retry a failed call on the model's behalf. A failed call is
//    a recorded failure.
//
// The loop terminates on a final answer, on the step ceiling, or on a
// transport error. Every turn is recorded so the run can be reconstructed
// after the fact.
const deny = code => { throw new Error(code); };
const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const bounded = (v, max) => typeof v === 'string' && v.length <= max && v.isWellFormed();

const DEFAULT_SYSTEM = [
  'You are a tool-using assistant operating inside a governed local runtime.',
  'You may request tools that are offered to you. You cannot create, modify or',
  'authorize tools. Call a tool when it is needed, and otherwise answer directly.',
  'When a tool is refused, do not attempt to achieve the same effect another way;',
  'explain what you needed and why it was not permitted.',
  'Be concise. Do not claim an action was performed unless a tool result says so.'
].join(' ');

export function createAgentLoop({ transport, authorizer, maxSteps = 8, maxTokens = 1024, maxCalls = 32, allowedTools = null, system = DEFAULT_SYSTEM, ledger = null, runId = null, journal = null, callGuard = null, verifier = null, criteria = null, trajectory = null, reflection = null, context = null, tools = null, toolRunner = null } = {}) {
  if (callGuard !== null && typeof callGuard !== 'function') deny('INVALID_CALL_GUARD');
  if (!transport || typeof transport.complete !== 'function') deny('INVALID_TRANSPORT');
  if (!authorizer || typeof authorizer.authorize !== 'function') deny('INVALID_AUTHORIZER');
  if (ledger !== null && (typeof ledger.openRun !== 'function')) deny('INVALID_LEDGER');
  // A journal makes a run resumable. It is optional, but when it is present it
  // must be able to save and load a checkpoint, and the run must carry an id
  // so a restart can find the same checkpoint again.
  if (journal !== null && (typeof journal.save !== 'function' || typeof journal.load !== 'function')) deny('INVALID_RUN_JOURNAL');
  if (journal !== null && !(typeof runId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(runId))) deny('INVALID_RUN_ID');
  if (verifier !== null && typeof verifier.verify !== 'function') deny('INVALID_VERIFIER');
  if (verifier === null && criteria !== null) deny('INVALID_VERIFIER');
  if (verifier !== null && !Array.isArray(criteria)) deny('INVALID_VERIFIER');
  if (trajectory !== null && typeof trajectory.recordTrajectory !== 'function') deny('INVALID_TRAJECTORY');
  if (reflection !== null && typeof reflection.reflect !== 'function') deny('INVALID_REFLECTION');
  // The governed context is the thing that makes outside content safe to
  // show a model, so it is not optional. Every tool result is screened before
  // it is placed in the model's context: a result that fails inspection is
  // withheld and replaced by a fixed marker, so an instruction hidden in a
  // tool result can never become something the model reads as an instruction.
  // A caller may supply a context to share one across a run; a caller that
  // supplies none gets the guard rather than the old behaviour, because a
  // module that forgets to pass a context must not be the reason an
  // instruction reaches a model.
  if (context === null) context = createContextScreener(createGuardedContext());
  if (typeof context.screen !== 'function') deny('INVALID_CONTEXT');
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 32) deny('INVALID_MAX_STEPS');
  if (!Number.isInteger(maxTokens) || maxTokens < 16 || maxTokens > 8192) deny('INVALID_MAX_TOKENS');
  if (!bounded(system, 10000)) deny('INVALID_SYSTEM_PROMPT');

  // The tool surface is the core registry by default. An operator may supply
  // a different surface, such as the sandboxed tools, and then it must supply
  // the runner that executes it: a catalogue with no runner would offer the
  // model a tool that cannot be run, and a runner with no catalogue would
  // execute something the model was never offered. Both are refused.
  const catalog=tools===null?toolCatalog():tools;
  if (tools!==null&&(!Array.isArray(catalog)||catalog.length<1||catalog.length>32||!catalog.every(t=>t&&typeof t.name==='string'&&typeof t.description==='string'&&t.inputSchema&&typeof t.inputSchema==='object'&&typeof t.validate==='function')||new Set(catalog.map(t=>t.name)).size!==catalog.length)) deny('INVALID_TOOL_CATALOG');
  const toolEntries=new Map(catalog.map(t=>[t.name,t]));
  if (toolRunner!==null&&typeof toolRunner!=='function') deny('INVALID_TOOL_RUNNER');
  if (tools!==null&&toolRunner===null) deny('INVALID_TOOL_RUNNER');
  if (toolRunner!==null&&tools===null) deny('INVALID_TOOL_CATALOG');
  if (!Number.isInteger(maxCalls)||maxCalls<1||maxCalls>64) deny('INVALID_MAX_CALLS');
  const names=allowedTools===null?catalog.map(t=>t.name):allowedTools;
  if (!Array.isArray(names)||names.length>catalog.length||new Set(names).size!==names.length||names.some(n=>!catalog.some(t=>t.name===n))) deny('INVALID_ALLOWED_TOOLS');
  const permitted=new Set(names);
  const definitions=toolDefinitions(catalog.filter(t=>permitted.has(t.name)));
  const runTool=toolRunner===null?((name,args,id)=>runVerifiedTool(name,args,id)):toolRunner;

  // Screen the tool results of one turn.
  //
  // Each result is screened on its own, because a result that is hostile by
  // itself must never reach the model. The results are then screened as a
  // group, because a directive split across two results is only visible when
  // the results are read together. A group that is hostile only together is
  // withheld whole: withholding one half leaves the directive readable.
  function screenTurnResults(turnResults) {
    if (turnResults.length === 0) return [];
    const singles = turnResults.map(entry => context.screen({ source: 'tool', id: entry.call.id, content: entry.content }));
    let group = null;
    if (turnResults.length > 1 && typeof context.screenBatch === 'function') {
      group = context.screenBatch(turnResults.map(entry => ({ source: 'tool', id: entry.call.id, content: entry.content })));
    }
    return turnResults.map((entry, index) => {
      const single = singles[index];
      const batched = group ? group[index] : null;
      if (!single.shown) return { ...entry, shown: single.text, withheld: { reason: single.reason, digest: single.digest } };
      if (batched && !batched.shown) return { ...entry, shown: batched.text, withheld: { reason: batched.reason, digest: batched.digest } };
      return { ...entry, shown: entry.receipt.output, withheld: null };
    });
  }

  async function run(objective) {    if (!bounded(objective, 2000) || !objective.trim()) deny('INVALID_OBJECTIVE');
    // A journal checkpoint for this run id, bound to the same objective, lets
    // a restarted process continue where the last one stopped. A checkpoint
    // for a different objective, or one that already reached a terminal state,
    // is not a resume: the run starts fresh.
    const saved = journal ? journal.load(runId) : null;
    const resume = saved && saved.state === 'running' && saved.objective === objective ? saved.checkpoint : null;
    const messages = resume && Array.isArray(resume.messages) ? resume.messages.map(m => ({ ...m })) : [{ role: 'user', content: objective }];
    const turns = resume && Array.isArray(resume.turns) ? resume.turns : [];
    const receipts = resume && Array.isArray(resume.receipts) ? resume.receipts : [];
    const refusals = resume && Array.isArray(resume.refusals) ? resume.refusals : [];
    // Records that were withheld before the model could see them. The run
    // reports them, so a withheld tool result is visible to the operator
    // rather than being silently absent.
    const quarantines = resume && Array.isArray(resume.quarantines) ? resume.quarantines : [];
    let final = resume && typeof resume.final === 'string' ? resume.final : null;
    const seenIds = new Set(resume && Array.isArray(resume.seenIds) ? resume.seenIds : []);
    const grantIds = new Set(resume && Array.isArray(resume.grantIds) ? resume.grantIds : []);
    let proposedCount = resume && Number.isInteger(resume.proposedCount) ? resume.proposedCount : 0;
    const startStep = turns.length;
    const resumed = startStep > 0;
    // The ledger is optional. When it is present, every authorized tool call
    // becomes a fenced work item in the shared durable scheduler.
    const runHandle = ledger ? ledger.openRun(runId ?? undefined) : null;
    const ledgerOutcomes = resume && Array.isArray(resume.ledgerOutcomes) ? resume.ledgerOutcomes : [];
    // The serializable slice of the loop that a restart needs. Everything
    // here is plain data: messages, receipts, the ids already spent and the
    // counters. The one-use grants are deliberately absent, because a grant
    // is not resumable — a resumed call is a fresh call with a fresh grant.
    const checkpoint = () => ({
      messages, turns, receipts, refusals, quarantines,
      seenIds: [...seenIds], grantIds: [...grantIds], proposedCount, final, ledgerOutcomes
    });
    const saveJournal = state => {
      if (journal === null) return;
      try { journal.save(runId, { objective, checkpoint: checkpoint(), state }); } catch { /* a journal write never aborts the run */ }
    };
    // The verifier is optional and only ever consulted once the conversation
    // is complete. Without it the loop keeps its historical behaviour and
    // never claims the objective was fulfilled: receipts prove individual
    // actions, not the whole objective. With it, the reviewed criteria are
    // adjudicated against the recorded receipts and the verdict replaces the
    // flat flag. An inconclusive verdict stays inconclusive.
    async function result(status,reason=null){
      const evidence=refusals.length?'contains-refusals':receipts.length?'verified-tool-receipts':'no-tool-evidence';
      let objectiveVerified=false;
      let verification=null;
      if(verifier!==null&&status==='completed'){
        verification=await verifier.verify({objective,criteria,receipts,final});
        objectiveVerified=verification.objectiveVerified===true;
      }
      // The trajectory is optional and is recorded only for a terminal run.
      // It records what was attempted and how it ended, so a later run of a
      // similar objective can be answered from what actually happened.
      if(trajectory!==null&&['completed','failed','incomplete'].includes(status)){
        const steps=turns.flatMap(turn=>turn.calls.map(call=>({tool:call.tool,outcome:call.outcome})));
        const outcome=status==='completed'?'completed':status==='failed'?'failed':status==='incomplete'?'incomplete':(refusals.length?'refused':'failed');
        try{trajectory.recordTrajectory({objective,steps,outcome});}catch{}
      }
      const record=Object.freeze({status,...(reason?{reason}:{}),objective,turns:Object.freeze(turns),receipts:Object.freeze(receipts),refusals:Object.freeze(refusals),quarantines:Object.freeze(quarantines.slice()),final,stepCount:turns.length,conversationComplete:status==='completed',objectiveVerified,evidence,...(verification?{verification:Object.freeze(verification)}:{}),...(runHandle?{ledger:Object.freeze(ledgerOutcomes.slice())}:{}),...(journal?{journal:Object.freeze({runId,resumed})}:{})});
      // A terminal state is written down so a restart does not resume a run
      // that already ended. Only a `running` checkpoint is resumable.
      saveJournal(status);
      // The reflection is optional. It is a critique of the finished run, so
      // it is produced after the record exists and is attached to it. A
      // reflection may only draw a lesson from a run whose objective was
      // verified, so an unverified run yields a critique and no claim.
      if(reflection!==null){
        try{return Object.freeze({...record,reflection:reflection.reflect({run:record})});}catch{}
      }
      return record;
    }

    for (let step = startStep; step < maxSteps; step++) {
      let turn;
      try {
        const request = buildRequest({ system, messages, tools: definitions, maxTokens });
        turn = snapshotTurn(await transport.complete(request));
      } catch (e) {
        return await result('failed',e instanceof Error ? e.message : 'TRANSPORT_FAILED');
      }
      if(turn.toolCalls.some(c=>seenIds.has(c.id))) return await result('failed','DUPLICATE_TOOL_CALL_ID');
      if(proposedCount+turn.toolCalls.length>maxCalls) return await result('incomplete','CALL_LIMIT_REACHED');
      for(const c of turn.toolCalls) seenIds.add(c.id);
      proposedCount+=turn.toolCalls.length;

      const record = {
        step: step + 1,
        text: turn.text,
        proposed: turn.toolCalls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments })),
        calls: []
      };

      // A turn with no proposed calls is the model's final answer.
      if (turn.toolCalls.length === 0) {
        record.kind = 'final';
        turns.push(Object.freeze(record));
        if(!turn.text?.trim()) return await result('failed','EMPTY_FINAL_ANSWER');
        final=turn.text;
        return await result('completed');
      }

      record.kind = 'tool';
      // The model's own text accompanies its calls and is preserved, so the
      // record shows the reasoning that produced the calls.
      messages.push(assistantCallMessage(turn));

      // The tool results of this turn are collected before they are shown.
      // Screening them one at a time is not enough: an attacker who splits a
      // directive across two results shows a record-at-a-time screen two
      // ordinary sentences and shows the model a complete instruction. So
      // the turn's results are screened as a group as well as individually,
      // and a group that is only hostile together is withheld whole.
      const turnResults = [];
      const turnMessages = [];
      const pushTurnMessage = (call, body, resultIndex = -1) => { turnMessages.push({ call, body, resultIndex }); };

      // A trusted objective guard may narrow tool authority, never broaden it.
      // Only receipts from earlier model turns qualify as observed evidence.
      const priorReceipts = callGuard ? Object.freeze(structuredClone(receipts)) : null;
      for (const call of turn.toolCalls) {
        let decision;
        const entry=toolEntries.get(call.name);
        const validInput=entry===undefined?false:tools===null?toolInputValid(call.name,call.arguments):entry.validate(call.arguments)===true;
        if(!permitted.has(call.name)||!validInput) decision={decision:'denied',reason:'INVALID_TOOL_INPUT'};
        else {
          let guardAllowed=true;
          if(callGuard){
            try{guardAllowed=callGuard(call,{priorReceipts,turnCallCount:turn.toolCalls.length,step:step+1})===true;}
            catch{guardAllowed=false;}
          }
          if(!guardAllowed)decision={decision:'denied',reason:'OBJECTIVE_CALL_DENIED'};
          else try {
            decision=authorizer.authorize(call);
            if(decision?.decision==='approved'){
              if(decision.callId!==call.id||decision.tool!==call.name||digest(decision.arguments)!==digest(call.arguments)||typeof decision.grantId!=='string'||!decision.grantId||grantIds.has(decision.grantId)) decision={decision:'denied',reason:'AUTHORIZATION_BINDING_DENIED'};
              else grantIds.add(decision.grantId);
            } else if(decision?.decision!=='denied'||!bounded(decision.reason,256)) decision={decision:'denied',reason:'AUTHORIZATION_FAILED'};
          } catch { decision={decision:'denied',reason:'AUTHORIZATION_FAILED'}; }
        }
        if (decision.decision !== 'approved') {
          const refusal = { callId: call.id, tool: call.name, reason: decision.reason };
          refusals.push(Object.freeze(refusal));
          record.calls.push(Object.freeze({ ...refusal, outcome: 'refused' }));
          // The model is told the call was refused. It may continue with
          // another call; it may not retry the same one into a bypass.
          pushTurnMessage(call, JSON.stringify({ error: 'REFUSED', reason: decision.reason }));
          continue;
        }
        let receipt;
        // When the shared scheduler is present, the call is claimed under a
        // fence before it runs. A denied proposal is never claimed: work that
        // was refused was never attempted.
        let claim = null;
        if (runHandle) {
          try {
            claim = runHandle.claim(call.id);
          } catch (e) {
            const reason = e instanceof Error ? e.message : 'WORK_ITEM_UNAVAILABLE';
            refusals.push(Object.freeze({ callId: call.id, tool: call.name, reason }));
            record.calls.push(Object.freeze({ callId: call.id, tool: call.name, outcome: 'failed', reason }));
            pushTurnMessage(call, JSON.stringify({ error: 'FAILED', reason }));
            continue;
          }
        }
        try {
          receipt = await runTool(call.name, call.arguments, call.id);
          if (!receipt||typeof receipt!=='object'||receipt.status!=='verified'||receipt.output===undefined||typeof receipt.outputHash!=='string') deny('TOOL_FAILED');
        } catch (e) {
          const reason = e instanceof Error ? e.message : 'TOOL_FAILED';
          if (claim) {
            // The failure is classified by the shared policy: a terminal
            // failure is written off, a transient one is scheduled for a
            // later attempt. The loop itself never re-runs the call.
            const decision = runHandle.settle(claim, 'failed', { error: String(reason).slice(0, 128) });
            ledgerOutcomes.push(Object.freeze({ callId: call.id, tool: call.name, state: decision.state, reason: decision.reason ?? String(reason).slice(0, 128) }));
          }
          refusals.push(Object.freeze({ callId: call.id, tool: call.name, reason }));
          record.calls.push(Object.freeze({ callId: call.id, tool: call.name, outcome: 'failed', reason }));
          pushTurnMessage(call, JSON.stringify({ error: 'FAILED', reason }));
          continue;
        }
        if (claim) {
          const decision = runHandle.settle(claim, 'completed', { tool: call.name });
          ledgerOutcomes.push(Object.freeze({ callId: call.id, tool: call.name, state: decision.state }));
        }
        receipts.push(receipt);
        // Everything a tool returns came from outside the trust root, so it
        // is screened before it is shown to the model. The screening happens
        // after the whole turn's calls have run, because a directive split
        // across two results is only visible when the results are read
        // together. A result that fails inspection is withheld and replaced
        // by a fixed marker: the model is told that content was withheld and
        // why it was not shown, and never what it said. The receipt keeps the
        // verified bytes for the operator, because the receipt is the
        // runtime's own evidence and the operator is inside the trust root.
        const content = typeof receipt.output === 'string' ? receipt.output : JSON.stringify(receipt.output);
        turnResults.push({ call, receipt, content });
        pushTurnMessage(call, null, turnResults.length - 1);
      }

      // Screen the turn's results, individually and as a group.
      const screened = screenTurnResults(turnResults);
      for (const entry of screened) {
        const { call, receipt, withheld } = entry;
        record.calls.push(Object.freeze({
          callId: call.id, tool: call.name, outcome: withheld ? 'quarantined' : 'executed',
          outputHash: receipt.outputHash, status: receipt.status,
          ...(withheld ? { withheld } : {})
        }));
        if (withheld) quarantines.push(Object.freeze({ callId: call.id, tool: call.name, ...withheld }));
      }
      for (const message of turnMessages) {
        const body = message.resultIndex >= 0 ? screened[message.resultIndex].shown : message.body;
        messages.push(toolResultMessage(message.call, body));
      }

      turns.push(Object.freeze(record));
      // The turn is complete: its calls ran and its results are in the
      // conversation. Writing the checkpoint here is what makes the next
      // start resume from this turn instead of replaying it.
      saveJournal('running');
    }

    // The step ceiling was reached without a final answer. The work done so
    // far is still reported; the run is not silently successful.
    return await result('incomplete','STEP_LIMIT_REACHED');
  }

  return Object.freeze({ run, tools: definitions, maxSteps, maxCalls });
}

// A stable digest of a completed run, so an operator can tell two runs apart
// and a receipt can be bound to the run that produced it.
export function runDigest(result) {
  if (!result || typeof result !== 'object') deny('INVALID_RUN');
  return digest({
    objective: result.objective,
    status: result.status,
    turns: result.turns,
    receipts: result.receipts,
    refusals: result.refusals,
    final: result.final,
    reason: result.reason ?? null,
    objectiveVerified: result.objectiveVerified ?? false,
    verificationHash: result.verification?.verificationHash ?? null
  });
}
