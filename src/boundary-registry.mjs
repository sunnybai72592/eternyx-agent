// The boundary registry: model-facing paths declare themselves, and the
// registry checks the declaration against the code.
//
// The model boundary registry (src/model-boundary.mjs) lists the places
// where outside content can reach a model, and it probes each one. It was
// correct and it was incomplete: the list was a frozen array, so a new
// module that showed content to a model was invisible to it until a human
// added it by hand. The release gate compared the list with itself, so the
// list could fall behind the code and the gate would still pass.
//
// This module closes that by construction. It reads the source of the
// runtime modules, finds the ones that call a model, and requires each of
// them to declare its boundary:
//
//   export const MODEL_BOUNDARY = Object.freeze({
//     id: 'planner.memory-context',
//     kind: 'memory context',
//     screening: 'guarded-context',
//     delegates: null,
//     note: '...'
//   });
//
// A model-facing module with no declaration is unregistered, and the audit
// fails closed. A module that claims to screen content but never imports
// the guard is lying, and the audit fails closed. A module that claims to
// delegate its screening to another module must name a boundary that is
// itself declared and screened. A content boundary that has no probe in the
// probe registry is unproved, and the audit fails closed.
//
// What this does not close: the audit reads source text, not the running
// program, so it can be fooled by a module that screens in one path and not
// another, and it cannot see content that reaches a model through a
// transport that is not a module in this repository. It proves that every
// model-facing module in this tree declares a boundary and that the
// declaration is honest about how the boundary is enforced; it does not
// prove that the enforcement is complete.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BOUNDARY_REGISTRY_SCHEMA = 'eternyx-boundary-registry-v1';

// The receivers whose `generate`/`complete` call is a call on a model.
//
// A model is reached through an adapter, a transport, a gateway, a router or
// a local model server. The names are the ones the runtime actually uses;
// a call on anything else — `runtime.complete`, a store's `complete` — is
// not a model call and is not a boundary.
export const MODEL_RECEIVERS = Object.freeze([
  'adapter', 'transport', 'gateway', 'provider', 'model', 'ollama', 'llm', 'local', 'engine', 'client'
]);

// The screening a module may declare.
//
//   guarded-context  the module puts outside content through the guard
//   transport-policy the module carries no content of its own; a transport
//                    applies locality, cost, ceiling and ledger policy
//   delegated        the module hands the content to another module that
//                    screens it, and names the boundary that does
export const SCREENINGS = Object.freeze(['guarded-context', 'transport-policy', 'delegated']);

// The modules that are not runtime paths.
//
// The acceptance harnesses call a gateway and an adapter on purpose: they
// are the thing that proves the gateway refuses things, so they are not
// themselves a boundary. The CLIs are operator surfaces over runtime
// modules, not paths to a model.
const NOT_RUNTIME = /(?:^|[-_.])(cli|acceptance)(?:[-_.]|$)/;

const deny = code => { throw Error(code); };

function parseDeclaration(source) {
  const marker = 'export const MODEL_BOUNDARY';
  const start = source.indexOf(marker);
  if (start === -1) return null;
  const open = source.indexOf('{', start);
  if (open === -1) return null;
  const close = source.indexOf('\n});', open);
  if (close === -1) return null;
  const block = source.slice(open, close);
  const field = name => {
    const match = new RegExp(`${name}:\\s*'([^']*)'`).exec(block);
    return match ? match[1] : null;
  };
  const declaration = {
    id: field('id'),
    kind: field('kind'),
    screening: field('screening'),
    delegates: field('delegates'),
    note: field('note')
  };
  // A declaration that is not complete is not a declaration. A boundary with
  // no id cannot be probed, and a boundary with no screening is an
  // assertion without a claim.
  if (!declaration.id || !/^[a-z0-9.-]{3,80}$/.test(declaration.id)) return null;
  if (!declaration.screening || !SCREENINGS.includes(declaration.screening)) return null;
  return declaration;
}

function modelCalls(source) {
  const found = [];
  const pattern = /([A-Za-z_$][\w$]*)\.(generate|complete)\s*\(/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    if (!MODEL_RECEIVERS.includes(match[1])) continue;
    found.push(`${match[1]}.${match[2]}`);
  }
  return [...new Set(found)];
}

function usesGuard(source) {
  return /createContextScreener|createGuardedContext|guarded-context\.mjs/.test(source);
}

// Audit the runtime modules.
//
// `dir` is the directory the runtime modules live in. The result lists every
// model-facing module it found, every module that is not registered, every
// declaration that does not match its code and every content boundary that
// has no probe. `passed` is true only when there are none of those.
export function auditBoundaryRegistration({ dir, probedBoundaries = [] } = {}) {
  if (typeof dir !== 'string' || dir.length === 0) deny('INVALID_BOUNDARY_REGISTRY_DIR');
  if (!Array.isArray(probedBoundaries)) deny('INVALID_BOUNDARY_REGISTRY_PROBES');
  let files;
  try {
    files = readdirSync(dir).filter(name => name.endsWith('.mjs'));
  } catch {
    deny('INVALID_BOUNDARY_REGISTRY_DIR');
  }

  const modules = [];
  for (const name of files.sort()) {
    if (NOT_RUNTIME.test(name)) continue;
    const source = readFileSync(join(dir, name), 'utf8');
    const calls = modelCalls(source);
    if (!calls.length) continue;
    const declaration = parseDeclaration(source);
    modules.push({ module: name, calls, declaration, guards: usesGuard(source) });
  }

  const byId = new Map();
  for (const entry of modules) {
    if (!entry.declaration) continue;
    byId.set(entry.declaration.id, entry);
  }

  const unregistered = [];
  const dishonest = [];
  const unprobed = [];
  const probed = new Set(probedBoundaries);

  for (const entry of modules) {
    if (!entry.declaration) {
      unregistered.push({ module: entry.module, calls: entry.calls });
      continue;
    }
    const declaration = entry.declaration;
    if (declaration.screening === 'guarded-context') {
      // It claims the guard and does not use it.
      if (!entry.guards) dishonest.push({ module: entry.module, boundary: declaration.id, reason: 'DECLARED_SCREENING_WITHOUT_GUARD' });
      // A content boundary that nothing probes is an unproved claim.
      if (!probed.has(declaration.id)) unprobed.push({ module: entry.module, boundary: declaration.id });
    }
    if (declaration.screening === 'delegated') {
      // It hands its screening to another boundary, and that boundary must
      // exist and must itself be screened by the guard.
      const target = declaration.delegates ? byId.get(declaration.delegates) : null;
      if (!target) dishonest.push({ module: entry.module, boundary: declaration.id, reason: 'DELEGATION_TARGET_NOT_DECLARED' });
      else if (target.declaration.screening !== 'guarded-context') dishonest.push({ module: entry.module, boundary: declaration.id, reason: 'DELEGATION_TARGET_NOT_SCREENED' });
    }
  }

  return {
    schema: BOUNDARY_REGISTRY_SCHEMA,
    modules: modules.map(entry => ({
      module: entry.module,
      calls: entry.calls,
      boundary: entry.declaration?.id ?? null,
      screening: entry.declaration?.screening ?? null,
      delegates: entry.declaration?.delegates ?? null
    })),
    unregistered,
    dishonest,
    unprobed,
    modelFacingModules: modules.length,
    passed: unregistered.length === 0 && dishonest.length === 0 && unprobed.length === 0
  };
}

// Audit this repository.
export function auditRepositoryBoundaries({ root = fileURLToPath(new URL('../', import.meta.url)), probedBoundaries = [] } = {}) {
  return auditBoundaryRegistration({ dir: join(root, 'src'), probedBoundaries });
}
