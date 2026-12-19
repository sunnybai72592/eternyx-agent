// The shape of a memory record, shared by the local store and the hosted one.
//
// The local memory (`src/muse/memory.mjs`) is one SQLite file on one machine.
// The hosted memory (`src/muse/hosted-memory-store.mjs`) is rows in a managed
// PostgreSQL that two hosts can both reach. They are the same *kind* of
// record — a profile fact that is a current value, and an episode that is an
// append-only hash-chained summary — so they have to agree on the details that
// make a record checkable:
//
//   * the **canonical body** of an episode: the same facts, serialised the
//     same way, so two stores that recorded the same episode produce the same
//     text and therefore the same hash;
//   * the **hash rule**: each episode commits to its predecessor, and the
//     hash covers the sequence number, the episode id, the time and the body.
//     A row that was edited is visible, not merely improbable;
//   * the **recall stems**: the deterministic lexical scoring, so the same
//     query over the same episodes always produces the same order.
//
// These live here, in one module, so the two stores cannot drift apart. A
// drift would not be a cosmetic bug: an episode recorded locally and read
// back from the hosted plane would fail to verify, and a recall that ranked
// differently on two hosts would make the memory a different memory depending
// on where it was read.
//
// What this does not close: this module decides how a record is *written* and
// how it is *checked*. It does not store anything, it does not decide who may
// read a record, and it does not make a recall semantically meaningful — the
// scoring is lexical, so a paraphrase of a past objective may not be found by
// it. A semantic projection is a later slice, and until then the recall is a
// stable function of the text and nothing more.

import { createHash } from 'node:crypto';

const deny = code => { throw Error(code); };

// The value the first episode of a scope commits to. A chain that starts
// anywhere else is not this chain.
export const MEMORY_GENESIS = 'GENESIS';

const sha = value => createHash('sha256').update(value).digest('hex');

// The canonical form of a value: the keys are sorted, so the text of a record
// does not depend on the order its fields happened to be written in.
export function canonicalMemoryBody(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) deny('INVALID_MEMORY_BODY');
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalMemoryBody);
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalMemoryBody(value[key]);
    return out;
  }
  deny('INVALID_MEMORY_BODY');
}

// The hash of an episode. The chain is the sequence of these: each one
// commits to the previous one's hash, so a record that was edited or removed
// breaks the chain at that point and `verify` says where.
export function memoryEpisodeHash(prevHash, { seq, episodeId, at, body }) {
  return sha(prevHash + '\n' + seq + '\n' + episodeId + '\n' + at + '\n' + body);
}

const STOP = new Set('a an and are as at be by for from in is it of on or that the this to was were with we i our you your they their he she them us but not no if then than so such can could will would shall should may might must do does did done have has had having about into over under again once here there when where why how all any both each few more most other some only own same too very just run goal thing'.split(' '));

function stem(word) {
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (word.length > 4 && word.endsWith('es')) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2);
  return word;
}

// The stems of a text. The stop words are dropped and the rest are stemmed,
// so "recalled" and "recall" are the same term. The set is a function of the
// text alone, so the same text always gives the same set.
export function memoryStems(text) {
  const raw = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const out = new Set();
  for (const word of raw) {
    if (word.length < 2 || STOP.has(word)) continue;
    out.add(stem(word));
  }
  return out;
}
