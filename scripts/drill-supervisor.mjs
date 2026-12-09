// Drill helper: supervise one objective in its own process so a test can kill
// it mid-mission and observe what the durable stores still know.
//
// The process prints a single JSON line when the claim is taken, then runs the
// reviewed graph. Killing it leaves the durable claim behind on purpose.
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {superviseNext} from '../src/objective-supervisor.mjs';

const path = process.argv[2];
const fault = process.argv[3] || 'hang-after-checkpoint';
const scope = { actor: 'owner', tenant: 'local' };

const store = openObjectiveQueue(path, { mode: 'local-rehearsal' });
const q = store.scope(scope);
const pending = q.list().filter((r) => r.state === 'approved');
if (pending.length === 0) {
 console.log(JSON.stringify({ claimed: false }));
 process.exit(2);
}
const claimed = pending.map((r) => r.id);
const settled = await superviseNext(store, scope, { fault });
console.log(JSON.stringify({ claimed: true, ids: claimed, settled: settled?.state ?? null }));
