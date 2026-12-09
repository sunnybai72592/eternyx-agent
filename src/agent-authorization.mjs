import { createSentinel } from './sentinel.mjs';
import { toolInputValid } from './core.mjs';

// Authorization for model-proposed tool calls.
//
// The rule this module exists to enforce: the model may propose, the
// runtime decides. Every proposed call passes through the same sentinel
// grants as a human-approved mission. A proposal is not an approval.
//
// The ordering is deliberate and each step is a genuine gate:
//   1. The proposal must name a registered tool. An unknown name is denied
//      before any grant is created, so it never consumes one.
//   2. The arguments must satisfy the tool's own validator. This runs
//      before authorization so a malformed proposal cannot consume a grant
//      either.
//   3. A one-use sentinel grant is created for exactly this call and
//      consumed by exactly this call.
//   4. The tool executes and its receipt is re-verified by the registry.
//
// A denied proposal is a normal, recorded outcome. It does not abort the
// loop: the model is told the call was refused and may try something else,
// which is how an agent stays useful without ever widening its own scope.

const deny = code => { throw new Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' &&
  Object.getPrototypeOf(v) === Object.prototype &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
// Registered tool identifiers use dotted names such as `text.find`. The
// pattern admits no path separator and no shell metacharacter, so a tool
// name can never name a program or a path.
const toolName = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v) && !v.includes('..');

// The authorizer holds one sentinel for its whole lifetime. It never issues
// a grant without an explicit call to authorize(), and it never reuses a
// consumed grant.
export function createAgentAuthorizer({ clock = Date.now, ttlMs = 60000 } = {}) {
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 300000) deny('INVALID_TTL');
  const sentinel = createSentinel({ clock });
  const scope = { actor: 'local-operator', tenant: 'local', resource: 'local-compute' };
  let grants = 0;

  function authorize(call, { context = scope } = {}) {
    // Step 1: the tool must be registered.
    if (!call || !exact(call, ['id', 'name', 'arguments'])) deny('INVALID_TOOL_CALL');
    if (!label(call.id) || !toolName(call.name)) deny('INVALID_TOOL_CALL');
    if (!toolInputValid(call.name, call.arguments)) {
      return Object.freeze({ decision: 'denied', reason: 'INVALID_TOOL_INPUT', callId: call.id, tool: call.name });
    }
    // Step 2: a one-use grant bound to this exact call.
    const mission = { objective: `agent tool call ${call.name}`, tasks: [{ id: call.id, tool: call.name, input: call.arguments }] };
    let grant;
    try {
      grant = sentinel.approve(context, mission, ttlMs);
      grants++;
    } catch (e) {
      return Object.freeze({ decision: 'denied', reason: e instanceof Error ? e.message : 'AUTHORIZATION_FAILED', callId: call.id, tool: call.name });
    }
    // Step 3: consume it immediately. A grant that is not consumed cannot be
    // used later, and a consumed grant cannot be used twice.
    let authorization;
    try {
      authorization = sentinel.consume(context, grant.grantId, mission);
    } catch (e) {
      return Object.freeze({ decision: 'denied', reason: e instanceof Error ? e.message : 'AUTHORIZATION_FAILED', callId: call.id, tool: call.name });
    }
    return Object.freeze({
      decision: 'approved',
      callId: call.id,
      tool: call.name,
      arguments: call.arguments,
      grantId: authorization.grantId,
      expiresAt: grant.expiresAt
    });
  }

  return Object.freeze({
    authorize,
    scope: Object.freeze({ ...scope }),
    stats: () => Object.freeze({ grants })
  });
}
