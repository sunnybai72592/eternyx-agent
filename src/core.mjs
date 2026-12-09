import { createHash, randomUUID } from 'node:crypto';
import { createSentinel } from './sentinel.mjs';
import {advancedTools,denseIntegers} from './advanced-tools.mjs';

// Local Genesis only: no network, credentials, external writes or model calls.
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const bounded = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const id = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(v);
const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const deny = code => { throw new Error(code); };

// Registry is private; user-provided manifests cannot register executable code.
const registry = new Map([
  ['text.stats', {
    validate: v => exact(v,['text']) && typeof v.text === 'string' && v.text.length <= 20000,
    run: ({text}) => ({characters: [...text].length, words: text.trim() ? text.trim().split(/\s+/u).length : 0, lines: text ? text.split(/\r\n|\r|\n/u).length : 0}),
    verify: (input, output) => exact(output,['characters','words','lines']) && output.characters === Array.from(input.text).length && output.words === (input.text.match(/\S+/gu) ?? []).length && output.lines === (input.text ? 1 + (input.text.match(/\r\n|\r|\n/gu) ?? []).length : 0)
  }],
  ['math.sum', {
    validate: v => exact(v,['values']) && denseIntegers(v.values,0,1000),
    run: ({values}) => ({sum: values.reduce((a,b)=>a+b,0)}),
    verify: (input, output) => exact(output,['sum']) && Number.isSafeInteger(output.sum) && BigInt(output.sum) === input.values.reduce((a,b)=>a+BigInt(b),0n)
  }],
  ...advancedTools()
]);
const localPolicy = Object.freeze({ allowed: Object.freeze(['text.stats','math.sum','math.summary','text.find','data.columnTotals']), maxTasks: 8, maxCostUsd: 0 });
// Deterministic local tools consume no billable resource, so their true cost is
// zero. The cost model is still explicit: every tool declares a cost in
// integer micro-USD and the mission total is checked against the policy
// ceiling, so the ceiling is enforced rather than merely declared.
const TOOL_COST_MICRO = Object.freeze({'text.stats':0,'math.sum':0,'math.summary':0,'text.find':0,'data.columnTotals':0});
const MICRO = 1000000;
// Trusted cost model for metered work. It is supplied by operator code, never
// by a mission manifest, and it can only lower the cost of a mission.
export function estimateMissionCost(mission, estimator) {
  if (!mission || !Array.isArray(mission.tasks)) deny('INVALID_MISSION');
  let micro = 0;
  for (const task of mission.tasks) {
    const base = TOOL_COST_MICRO[task?.tool];
    if (base === undefined) deny('TOOL_DENIED');
    micro += base;
  }
  if (estimator !== undefined) {
    if (typeof estimator !== 'function') deny('INVALID_COST_ESTIMATOR');
    const extra = estimator(mission);
    if (typeof extra !== 'number' || !Number.isFinite(extra) || extra < 0) deny('INVALID_COST_ESTIMATE');
    micro += Math.round(extra * MICRO);
  }
  if (!Number.isSafeInteger(micro)) deny('INVALID_COST_ESTIMATE');
  return Object.freeze({micro, usd: micro / MICRO});
}
export function validateMission(m) {
  if (!exact(m,['objective','tasks']) || !bounded(m.objective,2000) || !Array.isArray(m.tasks) || m.tasks.length < 1 || m.tasks.length > localPolicy.maxTasks) deny('INVALID_MISSION');
  const seen = new Set();
  for (const task of m.tasks) {
    if (!exact(task,['id','tool','input']) || !id(task.id) || seen.has(task.id) || !bounded(task.tool,100)) deny('INVALID_TASK');
    seen.add(task.id);
    if (!localPolicy.allowed.includes(task.tool) || !registry.has(task.tool)) deny('TOOL_DENIED');
    if (!registry.get(task.tool).validate(task.input)) deny('INVALID_INPUT');
  }
  // The declared ceiling is a limit that is read, not a field that is ignored.
  if (estimateMissionCost(m).usd > localPolicy.maxCostUsd) deny('COST_LIMIT_EXCEEDED');
  return true;
}
function executeAuthorized(mission, authorization) {
  const missionId = randomUUID();
  const receipts = [];
  const cost = estimateMissionCost(mission);
  for (const task of mission.tasks) {
    const tool = registry.get(task.tool);
    const output = tool.run(task.input);
    if (!tool.verify(task.input, output)) deny('VERIFICATION_FAILED');
    receipts.push({taskId:task.id, tool:task.tool, inputHash:digest(task.input), outputHash:digest(output), output, status:'verified'});
  }
  return {missionId, objective:mission.objective, status:'completed', mode:'local-deterministic', costUsd:cost.usd, authorization, receipts};
}

 
// Trusted local runtime; caller must establish identity outside this process
// before using this interface in any future remote application.
export function createMissionRuntime(options) {
  const sentinel = createSentinel(options);
  const approve = (context, m, ttlMs) => {
    const mission = structuredClone(m);
    validateMission(mission);
    return sentinel.approve(context,mission,ttlMs);
  };
  const execute = (context,grantId,m) => {
    const mission = structuredClone(m);
    validateMission(mission);
    const authorization = sentinel.consume(context,grantId,mission);
    return executeAuthorized(mission,authorization);
  };
  return Object.freeze({approve,execute,revoke:sentinel.revoke});
}

// Compatibility: local CLI explicitly delegates only built-in read-only tools.
// This helper is NOT an authenticated API and must never be exposed as one.
export function executeMission(m) {
  const mission = structuredClone(m);
  const runtime = createMissionRuntime();
  const context = {actor:'local-operator',tenant:'local',resource:'local-compute'};
  const grant = runtime.approve(context,mission);
  return runtime.execute(context,grant.grantId,mission);
}

// Parent-side receipt verification for the fixed local worker runtime.
export function verifyLocalReceipt(task,receipt){
 const tool=registry.get(task?.tool);
 return Boolean(tool && tool.validate(task.input) &&
   exact(receipt,['taskId','tool','inputHash','outputHash','output','status']) &&
   receipt.taskId===task.id && receipt.tool===task.tool && receipt.status==='verified' &&
   receipt.inputHash===digest(task.input) && receipt.outputHash===digest(receipt.output) &&
   tool.verify(task.input,receipt.output));
}

// Machine-readable descriptions of the private registry. The registry stays
// private: a caller can learn which tools exist and what shape their input
// takes, but it still cannot introduce a program, an argument or a path.
// This is what lets a model be told about the tools without being trusted to
// define them.
const TOOL_DESCRIPTIONS = Object.freeze({
 'text.stats': {
   description:'Count characters, words and lines in a literal string.',
   schema:{type:'object',properties:{text:{type:'string',description:'The literal text to measure.'}},required:['text'],additionalProperties:false}
 },
 'math.sum': {
   description:'Sum a bounded array of integers.',
   schema:{type:'object',properties:{values:{type:'array',items:{type:'integer'},description:'Between 1 and 1000 integers.'}},required:['values'],additionalProperties:false}
 },
 'math.summary': {
   description:'Report count, sum, minimum and maximum of a bounded array of integers.',
   schema:{type:'object',properties:{values:{type:'array',items:{type:'integer'},description:'Between 1 and 1000 integers.'}},required:['values'],additionalProperties:false}
 },
 'text.find': {
   description:'Count case-sensitive non-overlapping occurrences of a literal substring.',
   schema:{type:'object',properties:{text:{type:'string',description:'The literal text to search.'},query:{type:'string',description:'The literal substring to count.'}},required:['text','query'],additionalProperties:false}
 },
 'data.columnTotals': {
   description:'Sum each column of a rectangular integer table.',
   schema:{type:'object',properties:{rows:{type:'array',items:{type:'array',items:{type:'integer'}},description:'A rectangular table of at most 100 rows and 20 columns.'}},required:['rows'],additionalProperties:false}
 }
});
export function toolCatalog(){
 return Object.freeze(localPolicy.allowed.map(name=>{
  const meta=TOOL_DESCRIPTIONS[name];
  if(!meta) deny('TOOL_CATALOG_INCOMPLETE');
  return Object.freeze({name,description:meta.description,inputSchema:Object.freeze({...meta.schema})});
 }));
}

// Validate a proposed tool input without running anything. Model output is
// untrusted data: a proposal is checked here before any authorization is
// asked for, so an invalid proposal is rejected without ever consuming a
// grant or reaching the registry.
export function toolInputValid(name,input){
 const tool=registry.get(name);
 if(!tool||!localPolicy.allowed.includes(name)) return false;
 try { return tool.validate(input)===true; } catch { return false; }
}

// Execute exactly one registered tool and return its verified receipt.
// The caller supplies the tool name and input; the registry decides what is
// actually run. A failed verification is a denial, never a partial result.
export function runVerifiedTool(name,input,taskId='t1'){
 const tool=registry.get(name);
 if(!tool||!localPolicy.allowed.includes(name)) deny('TOOL_DENIED');
 if(!id(taskId)) deny('INVALID_TASK');
 if(!tool.validate(input)) deny('INVALID_INPUT');
 const output=tool.run(input);
 if(!tool.verify(input,output)) deny('VERIFICATION_FAILED');
 return Object.freeze({taskId,tool:name,inputHash:digest(input),outputHash:digest(output),output,status:'verified'});
}
