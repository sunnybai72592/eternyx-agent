// Provider-neutral model protocol.
//
// This module defines the contract between the agent and whatever model
// server answers it. It is deliberately not shaped like any one provider's
// API: the agent speaks messages and tool calls, and a transport maps that
// onto a concrete wire format.
//
// The central safety property is that model output is untrusted data. A model
// may PROPOSE a tool call. It may never DEFINE a tool, grant itself one, or
// decide that one is authorized. Tool definitions come from the private
// registry in core.mjs; authorization comes from the sentinel; execution is
// re-verified by the registry after it runs.

const deny = code => { throw new Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' &&
  Object.getPrototypeOf(v) === Object.prototype &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
// A tool name is a registered identifier, not a free label. The registry
// uses dotted names such as `text.find`, so dots are part of the name
// grammar. The pattern still admits no path separator, no whitespace and
// no shell metacharacter, so a tool name can never name a program.
const toolName = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v) && !v.includes('..');
const bounded = (v, max) => typeof v === 'string' && v.length <= max && v.isWellFormed();

// Roles used by the protocol. Only these four are ever produced.
const ROLES = Object.freeze(['system', 'user', 'assistant', 'tool']);

// A message is either plain content or a tool result. A tool message must
// name the call it answers, so a result can never be attached to the wrong
// call by the transport or the model.
export function validateMessage(m) {
  if (!m || !record(m)) deny('INVALID_MESSAGE');
  const { role, content, toolCallId, name } = m;
  if (!ROLES.includes(role)) deny('INVALID_MESSAGE_ROLE');
  if (role === 'tool') {
    if (!exact(m, ['role', 'content', 'toolCallId', 'name'])) deny('INVALID_MESSAGE');
    if (!label(toolCallId)) deny('INVALID_MESSAGE');
    if (!toolName(name)) deny('INVALID_MESSAGE');
    if (typeof content !== 'string' || content.length > 65536) deny('INVALID_MESSAGE');
    return true;
  }
  if (role === 'assistant' && Object.hasOwn(m, 'toolCalls')) {
    if (!exact(m, ['role', 'content', 'toolCalls']) || !m.toolCalls?.length) deny('INVALID_MESSAGE');
    return validateTurn({ text: m.content, toolCalls: m.toolCalls });
  }
  if (!exact(m, ['role', 'content'])) deny('INVALID_MESSAGE');
  if (typeof content !== 'string' || content.length > 65536) deny('INVALID_MESSAGE');
  return true;
}

function record(v) {
  return v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
}

// Copy only bounded JSON data; never hand the transport caller-owned schema
// objects or mutable nested history. Reject accessors and sparse arrays.
function snapshotRequestData(value) {
  let nodes=0;
  function copy(v,depth=0){
    if(++nodes>65536||depth>24)deny('REQUEST_DATA_LIMIT');
    if(v===null||typeof v==='boolean'||(typeof v==='number'&&Number.isFinite(v)))return v;
    if(bounded(v,65536))return v;
    if(Array.isArray(v)){
      if(v.length>4096||Object.keys(v).length!==v.length)deny('INVALID_REQUEST_DATA');
      const out=[];
      for(let i=0;i<v.length;i++){
        const d=Object.getOwnPropertyDescriptor(v,String(i));
        if(!d||!Object.hasOwn(d,'value'))deny('INVALID_REQUEST_DATA');
        out.push(copy(d.value,depth+1));
      }
      return Object.freeze(out);
    }
    if(record(v)){
      const keys=Object.keys(v);
      if(keys.length>256||keys.some(k=>!bounded(k,256)))deny('REQUEST_DATA_LIMIT');
      return Object.freeze(Object.fromEntries(keys.map(k=>{
        const d=Object.getOwnPropertyDescriptor(v,k);
        if(!d||!Object.hasOwn(d,'value'))deny('INVALID_REQUEST_DATA');
        return [k,copy(d.value,depth+1)];
      })));
    }
    deny('INVALID_REQUEST_DATA');
  }
  return copy(value);
}

// A tool call as the protocol expresses it: a call id, a registered tool
// name, and a JSON argument object. The arguments are parsed strictly: a
// string that is not valid JSON, or JSON that is not a plain object, is a
// malformed call rather than a call with empty arguments.
export function parseToolCall(raw) {
  if (!raw || !record(raw)) deny('INVALID_TOOL_CALL');
    if (!label(raw.id)) deny('INVALID_TOOL_CALL');
    if (!toolName(raw.name)) deny('INVALID_TOOL_CALL');
  const args = raw.arguments;
  if (typeof args === 'string') {
    let parsed;
    try { parsed = JSON.parse(args); } catch { deny('INVALID_TOOL_ARGUMENTS'); }
    if (!record(parsed)) deny('INVALID_TOOL_ARGUMENTS');
    return Object.freeze({ id: raw.id, name: raw.name, arguments: Object.freeze(parsed) });
  }
  if (!record(args)) deny('INVALID_TOOL_ARGUMENTS');
  return Object.freeze({ id: raw.id, name: raw.name, arguments: Object.freeze(args) });
}

// A model turn: optional assistant text plus zero or more proposed calls.
export function validateTurn(turn) {
  if (!turn || !record(turn)) deny('INVALID_TURN');
  if (!exact(turn, ['text', 'toolCalls'])) deny('INVALID_TURN');
  if (turn.text !== null && typeof turn.text !== 'string') deny('INVALID_TURN');
  if (turn.text !== null && turn.text.length > 65536) deny('INVALID_TURN');
  if (!Array.isArray(turn.toolCalls)) deny('INVALID_TURN');
  if (turn.toolCalls.length > 8) deny('TOO_MANY_TOOL_CALLS');
  const ids = new Set();
  for (const c of turn.toolCalls) {
    if (!c || !record(c) || !exact(c, ['id', 'name', 'arguments'])) deny('INVALID_TOOL_CALL');
    if (!label(c.id) || !toolName(c.name)) deny('INVALID_TOOL_CALL');
    if (ids.has(c.id)) deny('DUPLICATE_TOOL_CALL_ID');
    ids.add(c.id);
    if (!record(c.arguments)) deny('INVALID_TOOL_ARGUMENTS');
  }
  return true;
}

// Convert the private tool catalog into the neutral description a model is
// shown. This is a read of the registry, never a way to extend it.
export function toolDefinitions(catalog) {
  if (!Array.isArray(catalog) || catalog.length > 32) deny('INVALID_CATALOG');
  return snapshotRequestData(catalog.map(t => ({
    name: t.name,
    description: t.description,
    parameters: t.inputSchema
  })));
}

// Build the neutral request a transport receives.
export function buildRequest({ system, messages, tools, maxTokens }) {
  if (typeof system !== 'string' || system.length > 10000) deny('INVALID_SYSTEM_PROMPT');
  if (!Array.isArray(messages) || messages.length > 64) deny('INVALID_MESSAGES');
  const pending = new Map(), seen = new Set();
  for (const m of messages) {
    validateMessage(m);
    if (m.role === 'tool') {
      if (pending.get(m.toolCallId) !== m.name) deny('INVALID_TOOL_HISTORY');
      pending.delete(m.toolCallId);
      continue;
    }
    if (pending.size) deny('INVALID_TOOL_HISTORY');
    if (m.role === 'assistant' && m.toolCalls) {
      for (const c of m.toolCalls) {
        if (seen.has(c.id)) deny('DUPLICATE_TOOL_CALL_ID');
        seen.add(c.id);
        pending.set(c.id, c.name);
      }
    }
  }
  if (pending.size) deny('INVALID_TOOL_HISTORY');
  if (!Array.isArray(tools) || tools.length>32) deny('INVALID_TOOLS');
  if (!Number.isInteger(maxTokens) || maxTokens < 16 || maxTokens > 8192) deny('INVALID_MAX_TOKENS');
  const snapshot=snapshotRequestData({system,messages,tools,maxTokens});
  if(Buffer.byteLength(JSON.stringify(snapshot),'utf8')>2097152)deny('REQUEST_DATA_LIMIT');
  return snapshot;
}

// The result of a tool execution, as it is returned to the model. The output
// is a string because a model reads text; the authoritative structured result
// stays in the receipt held by the runtime.
export function toolResultMessage(call, output) {
  const text = typeof output === 'string' ? output : JSON.stringify(output);
  if (text.length > 65536) deny('TOOL_RESULT_TOO_LARGE');
  return Object.freeze({ role: 'tool', content: text, toolCallId: call.id, name: call.name });
}

// Bounded immutable JSON snapshot of untrusted model output.
export function snapshotTurn(turn) {
  let nodes=0,bytes=0;
  function charge(v){
    bytes+=Buffer.byteLength(JSON.stringify(v),'utf8');
    if(bytes>262144)deny('TOOL_ARGUMENT_LIMIT');
  }
  function copy(v, depth=0) {
    if (++nodes>16384 || depth>16) deny('TOOL_ARGUMENT_LIMIT');
    if (v===null || typeof v==='boolean' || (typeof v==='number' && Number.isFinite(v)) || bounded(v,65536)) {
      charge(v);return v;
    }
    if (Array.isArray(v)) {
      if(v.length>4096)deny('TOOL_ARGUMENT_LIMIT');
      if(Reflect.ownKeys(v).length!==v.length+1)deny('INVALID_TOOL_ARGUMENTS');
      const out=[];
      for(let i=0;i<v.length;i++){
        const d=Object.getOwnPropertyDescriptor(v,String(i));
        if(!d||!Object.hasOwn(d,'value')||!d.enumerable)deny('INVALID_TOOL_ARGUMENTS');
        out.push(copy(d.value,depth+1));
      }
      return Object.freeze(out);
    }
    if (record(v)) {
      const keys=Reflect.ownKeys(v);
      if(keys.length>256 || keys.some(k=>!bounded(k,256))) deny('TOOL_ARGUMENT_LIMIT');
      return Object.freeze(Object.fromEntries(keys.map(k=>{
        const d=Object.getOwnPropertyDescriptor(v,k);
        if(!d||!Object.hasOwn(d,'value')||!d.enumerable)deny('INVALID_TOOL_ARGUMENTS');
        charge(k);
        return [k,copy(d.value,depth+1)];
      })));
    }
    deny('INVALID_TOOL_ARGUMENTS');
  }
  const out=copy(turn);
  validateTurn(out);
  if (Buffer.byteLength(JSON.stringify(out),'utf8')>262144) deny('TOOL_ARGUMENT_LIMIT');
  return out;
}
export function assistantCallMessage(turn) {
  const v=snapshotTurn(turn);
  if (!v.toolCalls.length) deny('INVALID_MESSAGE');
  return Object.freeze({role:'assistant',content:v.text,toolCalls:v.toolCalls});
}

export const MODEL_PROTOCOL = Object.freeze({
  version: 'eternyx-model-protocol-v2',
  roles: ROLES,
  validateMessage,
  validateTurn,
  snapshotTurn,
  assistantCallMessage,
  parseToolCall,
  toolDefinitions,
  buildRequest,
  toolResultMessage
});
