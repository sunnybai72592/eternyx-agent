// Shared failure policy for every durable worker surface.
//
// The distinction that matters is not "did it fail" but "would running the
// exact same reviewed work again produce a different result". A transient
// worker crash or a transient IO error does. A governance denial, a receipt
// mismatch or an invalid plan never does, and retrying those would be the
// runtime trying to argue with the policy that refused it.
//
// Every queue that runs reviewed work imports this module, so "retryable" has
// exactly one meaning across the whole system. A surface that invents its own
// retry list would be able to retry a denial the scheduler considers terminal.
const deny = (code) => { throw Error(code); };

// Error codes that describe a failure of the *attempt*, not of the *work*.
// The reviewed plan is unchanged, so the same plan may run again.
export const RETRYABLE_ERRORS = Object.freeze(new Set([
  'WORKER_CRASHED',
  'WORKER_SPAWN_FAILED',
  'WORKER_TRANSIENT',
  'DISPATCH_TRANSIENT',
  'LEASE_EXPIRED',
  'IO_TRANSIENT'
]));

// Everything else is terminal by construction. A refusal is a result, not an
// obstacle, so it is never retried on the model's behalf.
export function classifyFailure (code, { retryable = RETRYABLE_ERRORS } = {}) {
  if (typeof code !== 'string' || code.length === 0 || code.length > 128) deny('INVALID_FAILURE_CODE');
  return retryable.has(code) ? 'retryable' : 'terminal';
}

export function defaultRetryPolicy () {
  return Object.freeze({
    maxAttempts: 3,
    baseDelayMs: 1000,
    maxDelayMs: 30000,
    jitter: 0.2
  });
}

export function validateRetryPolicy (policy) {
  const p = policy === undefined ? defaultRetryPolicy() : policy;
  if (p === null || typeof p !== 'object' || Array.isArray(p)) deny('INVALID_RETRY_POLICY');
  const keys = Object.keys(p).sort().join(',');
  if (keys !== 'baseDelayMs,jitter,maxAttempts,maxDelayMs') deny('INVALID_RETRY_POLICY');
  const { maxAttempts, baseDelayMs, maxDelayMs, jitter } = p;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 16) deny('INVALID_RETRY_POLICY');
  if (!Number.isSafeInteger(baseDelayMs) || baseDelayMs < 1 || baseDelayMs > 600000) deny('INVALID_RETRY_POLICY');
  if (!Number.isSafeInteger(maxDelayMs) || maxDelayMs < baseDelayMs || maxDelayMs > 3600000) deny('INVALID_RETRY_POLICY');
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) deny('INVALID_RETRY_POLICY');
  return Object.freeze({ maxAttempts, baseDelayMs, maxDelayMs, jitter });
}

// Exponential backoff with symmetric jitter. Jitter prevents a fleet of
// workers that lost the same dependency from retrying in lockstep.
export function backoffMs (attempt, policy, random = Math.random) {
  const p = validateRetryPolicy(policy);
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 64) deny('INVALID_RETRY_ATTEMPT');
  if (typeof random !== 'function') deny('INVALID_RETRY_POLICY');
  const exponential = Math.min(p.maxDelayMs, p.baseDelayMs * (2 ** (attempt - 1)));
  const spread = exponential * p.jitter;
  const offset = (random() * 2 - 1) * spread;
  return Math.max(1, Math.round(exponential + offset));
}

// Whether another attempt is allowed, and when it may start.
export function retryDecision (attempt, errorCode, policy, random = Math.random) {
  const p = validateRetryPolicy(policy);
  const kind = classifyFailure(errorCode);
  if (kind === 'terminal') return Object.freeze({ retry: false, reason: 'TERMINAL_FAILURE', kind, attempt, nextAttemptAt: null });
  if (attempt >= p.maxAttempts) return Object.freeze({ retry: false, reason: 'RETRY_BUDGET_EXHAUSTED', kind, attempt, nextAttemptAt: null });
  return Object.freeze({ retry: true, reason: 'RETRYABLE_FAILURE', kind, attempt, nextAttemptAt: null, delayMs: backoffMs(attempt, p, random) });
}
