// The controlled effect: something outside the database that a mission does.
//
// The execution plane keeps the *state* of a mission. The effect itself is
// not in the database — a receipt is a record of it, not the thing. So the
// effect has to live somewhere a second host can look at, and that somewhere
// has to be different from the database, or the receipt would only be
// proving the database agrees with itself.
//
// This module is that somewhere, and it is deliberately a filesystem: a
// directory of files. It is small on purpose.
//
//   * a **keyed** effect writes one file whose name is the idempotency key.
//     Writing it again is the same file, so the effect happens once, and it
//     can be *read back* by asking for the key. That is the property that
//     makes recovery safe: a recovered worker looks before it acts.
//   * an **unkeyed** effect writes a new file every time, with a name that
//     carries the attempt. It cannot be read back by a key, because there is
//     no key: the worker can only count the files, and a count it cannot
//     attribute to its own attempt is exactly the uncertainty that must not
//     be resolved by acting again.
//
// The distinction is the point of the whole exercise. A system whose effects
// can be keyed and read back can be made exactly-once. A system whose
// effects cannot be cannot — and the honest answer there is to stop and
// reconcile, not to try harder.
//
// What this does not close: a directory of files is a stand-in for an
// external system, not one. It cannot model a provider that bills, a
// network that half-connects, or a receipt that arrives out of band. It
// proves the *recovery discipline* — look before you act, and reconcile when
// you cannot look — and it proves it against a real second process, but the
// external system in production has to have the same two properties for the
// result to hold: an idempotency key it will accept, and a way to ask it
// what it did with that key. It does no real spending and reaches no
// network.

import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);

export const EFFECT_MODES = Object.freeze(['keyed', 'unkeyed']);

export function createExternalEffectSink({ directory, clock = Date.now } = {}) {
  if (typeof directory !== 'string' || directory.length === 0) deny('EFFECT_DIRECTORY_REQUIRED');
  if (typeof clock !== 'function') deny('INVALID_EFFECT_SINK_CONFIG');
  mkdirSync(directory, { recursive: true });

  const safe = value => String(value).replace(/[^A-Za-z0-9_-]/g, '_');
  // The attempts are numbered inside the sink, so two unkeyed effects in the
  // same millisecond are still two files. An unkeyed effect that silently
  // overwrote its predecessor would be an effect that happened once and
  // looked like it happened twice — or the other way round.
  let attempts = 0;

  const sink = {
    mode: 'filesystem',
    directory,

    // Perform the effect. A keyed effect is one file under its key; writing
    // it twice is the same file. An unkeyed effect is a new file every time.
    //
    // The return value says whether *this* call wrote it, which is what the
    // caller needs to know about its own attempt.
    async perform({ key, mode, kind, payload } = {}) {
      if (!label(key)) deny('INVALID_EFFECT_KEY');
      if (!EFFECT_MODES.includes(mode)) deny('INVALID_EFFECT_MODE');
      if (typeof kind !== 'string' || kind.length === 0 || kind.length > 64) deny('INVALID_EFFECT_KIND');
      if (payload === null || typeof payload !== 'object') deny('INVALID_EFFECT_PAYLOAD');
      const at = clock();
      if (mode === 'keyed') {
        const file = join(directory, 'keyed-' + safe(key) + '.json');
        if (existsSync(file)) {
          const existing = JSON.parse(readFileSync(file, 'utf8'));
          return Object.freeze({
            key,
            mode,
            performed: false,
            alreadyPresent: true,
            receipt: Object.freeze(existing)
          });
        }
        const receipt = { key, kind, payload, performedAt: at };
        // The write is exclusive, so two workers racing on the same key
        // cannot both write it: the second one loses the race and reads the
        // first one's file.
        writeFileSync(file, JSON.stringify(receipt), { flag: 'wx' });
        return Object.freeze({ key, mode, performed: true, alreadyPresent: false, receipt: Object.freeze(receipt) });
      }
      attempts += 1;
      const file = join(directory, 'unkeyed-' + safe(key) + '-' + at + '-' + attempts + '.json');
      const receipt = { key, kind, payload, performedAt: at, attempt: attempts };
      writeFileSync(file, JSON.stringify(receipt), { flag: 'wx' });
      return Object.freeze({ key, mode, performed: true, alreadyPresent: false, receipt: Object.freeze(receipt) });
    },

    // Read a keyed effect back. This is the read that turns "may have
    // happened" into "did happen". An unkeyed effect has no such read, and
    // `readBack` says so rather than guessing.
    async readBack({ key, mode } = {}) {
      if (!label(key)) deny('INVALID_EFFECT_KEY');
      if (!EFFECT_MODES.includes(mode)) deny('INVALID_EFFECT_MODE');
      if (mode === 'unkeyed') {
        return Object.freeze({ readable: false, reason: 'EFFECT_NOT_READABLE_BACK', receipt: null });
      }
      const file = join(directory, 'keyed-' + safe(key) + '.json');
      if (!existsSync(file)) return Object.freeze({ readable: true, found: false, receipt: null });
      const receipt = JSON.parse(readFileSync(file, 'utf8'));
      return Object.freeze({ readable: true, found: true, receipt: Object.freeze(receipt) });
    },

    // How many unkeyed effects of a kind are there. A worker that cannot key
    // its effect can still count, and a count it cannot attribute to a
    // particular attempt is the uncertainty that must not be resolved by
    // repeating the effect.
    async countUnkeyed({ kind } = {}) {
      if (typeof kind !== 'string' || kind.length === 0) deny('INVALID_EFFECT_KIND');
      const files = readdirSync(directory);
      let count = 0;
      for (const file of files) {
        if (!file.startsWith('unkeyed-')) continue;
        const receipt = JSON.parse(readFileSync(join(directory, file), 'utf8'));
        if (receipt.kind === kind) count += 1;
      }
      return count;
    },

    // Every effect, for the drill to count independently. The drill does not
    // trust the sink's own tally: it reads the directory itself.
    async list() {
      return readdirSync(directory).sort().map(file => ({
        file,
        receipt: JSON.parse(readFileSync(join(directory, file), 'utf8'))
      }));
    }
  };
  return Object.freeze(sink);
}
