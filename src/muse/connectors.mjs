import { createHash } from 'node:crypto';

// Connectors are the integration seam: how a Muse-class plan reaches an app.
//
// A plan may name only a capability string such as `calendar.create`. The
// registry decides whether that string is registered, what side-effect class it
// carries and which handler — an operator function, never model output — runs
// it. A plan cannot register a connector, cannot widen the set of registered
// capabilities and cannot mark a write as a read. Registration is a module
// call made by the process that owns the connector, not a value the planner can
// produce.
//
// This slice performs no network call and holds no credential. A connector is
// an operator adapter plus a manifest: the manifest is the reviewed contract
// (name, capabilities, required scopes, side-effect class) and the handler is
// the only thing that acts. Attaching a real API later means supplying a
// handler that talks to it; the loop, the registry and the receipt shape stay
// the same. The required `origin`/`scopes` metadata is carried here but nothing
// requests a scope yet, so the manifest is honest about that boundary.
//
// Every execution returns a receipt. Unlike a local tool, a connector side
// effect cannot be re-run to re-verify it, so `verifyConnectorReceipt` checks
// the recorded output against its hash and the receipt's shape. The thread's
// hash chain is what protects the record around it.

const deny = code => { throw Error(code); };
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && v.isWellFormed() && !v.includes('\0');
const plainText = (v, max) => typeof v === 'string' && v.length <= max && v.isWellFormed() && !v.includes('\0');
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) && !['__proto__', 'constructor', 'prototype'].includes(v);
const capability = v => typeof v === 'string' && /^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+){1,4}$/.test(v);
const scopeName = v => typeof v === 'string' && /^[a-z][a-z0-9:._-]{0,63}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const scopeOK = v => exact(v, ['actor', 'tenant']) && label(v.actor) && label(v.tenant);
const sha = v => createHash('sha256').update(v).digest('hex');
const MAX_BODY = 65536;

export const SIDE_EFFECTS = Object.freeze(['read', 'write']);
export const MAX_CONNECTORS = 16;
export const MAX_CAPABILITIES = 16;

// The digest of a piece of content, as a write confirmation carries it.
//
// A write is proved by what was *stored*, not by what the handler was asked
// to store. The connector stores the content, reads it back from the
// destination, and reports the digest of what it read. The outcome check
// recomputes the digest of the content the intent named and compares, so a
// write that stored something else cannot pass by asserting a version.
export function contentDigest(content) {
  if (typeof content !== 'string') deny('INVALID_CONNECTOR_CONTENT');
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function canon(v) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) deny('INVALID_CONNECTOR_OUTPUT');
    return v;
  }
  if (Array.isArray(v)) return v.map(canon);
  if (record(v)) {
    const out = {};
    for (const key of Object.keys(v).sort()) out[key] = canon(v[key]);
    return out;
  }
  deny('INVALID_CONNECTOR_OUTPUT');
}

// A capability may name the argument that carries the content it stores.
//
// `contentField` is reviewed operator metadata: it says which argument of the
// write is the content that lands in the destination. The outcome check uses
// it to recompute the digest of the intended content, so a write is proved
// against the content the goal named rather than against a version number a
// handler chose to report. It is optional: a capability that stores no
// content (a deletion, a booking) does not need one.
function checkCapability(def) {
  const keys = Object.keys(def);
  if (keys.length !== 4 && keys.length !== 5) deny('INVALID_CONNECTOR_CAPABILITY');
  if (!exact(def, keys.length === 5
    ? ['name', 'sideEffect', 'description', 'scopes', 'contentField']
    : ['name', 'sideEffect', 'description', 'scopes'])) deny('INVALID_CONNECTOR_CAPABILITY');
  if (!capability(def.name) || !SIDE_EFFECTS.includes(def.sideEffect) || !text(def.description, 300)) deny('INVALID_CONNECTOR_CAPABILITY');
  if (!Array.isArray(def.scopes) || def.scopes.length > 8 || !def.scopes.every(scopeName)) deny('INVALID_CONNECTOR_CAPABILITY');
  if (new Set(def.scopes).size !== def.scopes.length) deny('INVALID_CONNECTOR_CAPABILITY');
  const contentField = keys.length === 5 ? def.contentField : null;
  if (contentField !== null && (!label(contentField) || def.sideEffect !== 'write')) deny('INVALID_CONNECTOR_CAPABILITY');
  return Object.freeze({
    name: def.name,
    sideEffect: def.sideEffect,
    description: def.description,
    scopes: Object.freeze([...def.scopes]),
    contentField
  });
}

// Validate an operator-supplied manifest and freeze it. The manifest is the
// reviewed contract; the handler is operator code and the only thing that acts.
export function defineConnector(manifest) {
  if (!exact(manifest, ['id', 'title', 'capabilities', 'handler'])) deny('INVALID_CONNECTOR');
  if (!label(manifest.id) || !text(manifest.title, 200) || typeof manifest.handler !== 'function') deny('INVALID_CONNECTOR');
  if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length < 1 || manifest.capabilities.length > MAX_CAPABILITIES) deny('INVALID_CONNECTOR');
  const capabilities = manifest.capabilities.map(checkCapability);
  if (new Set(capabilities.map(c => c.name)).size !== capabilities.length) deny('INVALID_CONNECTOR_CAPABILITY');
  return Object.freeze({ id: manifest.id, title: manifest.title, capabilities: Object.freeze(capabilities), handler: manifest.handler });
}

function checkRegistry(registry) {
  if (registry === null || typeof registry !== 'object') deny('INVALID_CONNECTOR_REGISTRY');
  for (const name of ['catalog', 'supports', 'describe', 'execute']) {
    if (typeof registry[name] !== 'function') deny('INVALID_CONNECTOR_REGISTRY');
  }
  return registry;
}

// Build the operator's registry from manifests. Duplicate ids and duplicate
// capability names are refused outright rather than resolved by overwriting,
// because "which connector answers `calendar.create`?" must have one answer.
export function createConnectorRegistry({ connectors = [] } = {}) {
  if (!Array.isArray(connectors) || connectors.length < 1 || connectors.length > MAX_CONNECTORS) deny('INVALID_CONNECTOR_REGISTRY');
  const byId = new Map();
  const byCapability = new Map();
  for (const entry of connectors) {
    const connector = defineConnector(entry);
    if (byId.has(connector.id)) deny('DUPLICATE_CONNECTOR');
    byId.set(connector.id, connector);
    for (const def of connector.capabilities) {
      if (byCapability.has(def.name)) deny('DUPLICATE_CAPABILITY');
      byCapability.set(def.name, { connector, def });
    }
  }

  function catalog() {
    return Object.freeze([...byCapability.values()]
      .map(({ connector, def }) => Object.freeze({
        capability: def.name,
        connectorId: connector.id,
        sideEffect: def.sideEffect,
        description: def.description,
        scopes: Object.freeze([...def.scopes]),
        contentField: def.contentField
      }))
      .sort((a, b) => a.capability < b.capability ? -1 : a.capability > b.capability ? 1 : 0));
  }

  function supports(name) {
    return typeof name === 'string' && byCapability.has(name);
  }

  function describe(name) {
    if (!supports(name)) return null;
    const { connector, def } = byCapability.get(name);
    return Object.freeze({
      capability: def.name,
      connectorId: connector.id,
      sideEffect: def.sideEffect,
      contentField: def.contentField
    });
  }

  function checkInput(input) {
    if (!record(input)) deny('INVALID_CONNECTOR_INPUT');
    let raw;
    try { raw = JSON.stringify(input); } catch { deny('INVALID_CONNECTOR_INPUT'); }
    if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_BODY) deny('INVALID_CONNECTOR_INPUT');
    let body;
    try { body = JSON.stringify(canon(input)); } catch { deny('INVALID_CONNECTOR_INPUT'); }
    if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > MAX_BODY) deny('INVALID_CONNECTOR_INPUT');
    return body;
  }

  async function execute(scope, name, input, taskId) {
    if (!scopeOK(scope)) deny('INVALID_CONNECTOR_SCOPE');
    if (!label(taskId)) deny('INVALID_CONNECTOR_INPUT');
    if (!supports(name)) deny('CONNECTOR_NOT_REGISTERED');
    const body = checkInput(input);
    const { connector, def } = byCapability.get(name);

    let output;
    try {
      output = await connector.handler(scope, { capability: def.name, input: structuredClone(input) });
    } catch {
      deny('CONNECTOR_EXECUTION_FAILED');
    }
    let raw;
    try { raw = JSON.stringify(output); } catch { deny('INVALID_CONNECTOR_OUTPUT'); }
    if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_BODY) deny('INVALID_CONNECTOR_OUTPUT');
    let encoded;
    try { encoded = JSON.stringify(canon(output)); } catch { deny('INVALID_CONNECTOR_OUTPUT'); }
    if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > MAX_BODY) deny('INVALID_CONNECTOR_OUTPUT');

    const receipt = Object.freeze({
      taskId,
      tool: def.name,
      connector: connector.id,
      sideEffect: def.sideEffect,
      inputHash: sha(body),
      outputHash: sha(encoded),
      output: structuredClone(output),
      status: 'verified'
    });
    return Object.freeze({ status: 'verified', receipt });
  }

  return Object.freeze({ catalog, supports, describe, execute });
}

// Structural re-verification: the recorded output must hash to the recorded
// outputHash and the receipt must name a capability and a side-effect class.
// This cannot prove the external effect happened; it proves the record was not
// altered, which is why the thread hash chain wraps it.
export function verifyConnectorReceipt(receipt) {
  if (!exact(receipt, ['taskId', 'tool', 'connector', 'sideEffect', 'inputHash', 'outputHash', 'output', 'status'])) return false;
  if (receipt.status !== 'verified') return false;
  if (!label(receipt.taskId) || !capability(receipt.tool) || !label(receipt.connector)) return false;
  if (!SIDE_EFFECTS.includes(receipt.sideEffect)) return false;
  if (typeof receipt.inputHash !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.inputHash)) return false;
  if (typeof receipt.outputHash !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.outputHash)) return false;
  try { return sha(JSON.stringify(canon(receipt.output))) === receipt.outputHash; } catch { return false; }
}

export { checkRegistry as assertConnectorRegistry };
