// A mandate host, as a separate operating system process.
//
// The drill needs two hosts that are not the same process, each reaching the
// mandate authority through its own proxy, so that a link can be cut for one
// without touching the other. This is the child side: it opens
// `openMandateHost` with an injected `src/mandate-authority-client.mjs`
// ledger, reads one JSON command per line on stdin and writes one JSON result
// per line on stdout.
//
// The host only ever knows what its socket tells it. When the proxy is
// severed the client raises `MANDATE_AUTHORITY_UNREACHABLE`; the child reports
// that failure rather than pretending the call succeeded. That is the whole
// point of putting the process boundary here.
//
// What this does not close: the child is a process on the same machine and
// not a machine on another network, and its clock is the same clock as the
// authority's. Its per-host signed principal and the response-verification key
// are handed to the process in its environment, which are bearer secrets: a
// process with the same user can read them, and the response key is symmetric
// so the host could also sign as the authority. It is a real process making
// real mutually authenticated socket calls over a plaintext loopback link, and
// it is not a real remote host.
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { openMandateHost } from './mandate-host.mjs';
import { openMandateAuthorityClient } from './mandate-authority-client.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');

let config;
try {
  config = JSON.parse(process.argv[2]);
} catch {
  process.stderr.write('mandate-partition-host: a JSON config argument is required\n');
  process.exit(2);
}

let host;
try {
  host = openMandateHost({
    supervisorPath: config.supervisorPath,
    escalationPath: config.escalationPath,
    scope: config.scope,
    hostId: config.hostId,
    maxSlots: config.maxSlots,
    ttlMs: config.ttlMs,
    clock: () => config.clockMs,
    ledger: openMandateAuthorityClient({
      url: config.authorityUrl,
      token: process.env.ETERNYX_MANDATE_HOST_TOKEN ?? null,
      authorityKey: process.env.ETERNYX_MANDATE_AUTHORITY_RESPONSE_KEY ? Buffer.from(process.env.ETERNYX_MANDATE_AUTHORITY_RESPONSE_KEY, 'base64') : null,
      timeoutMs: config.timeoutMs ?? 2000
    })
  });
} catch (error) {
  process.stderr.write('mandate-partition-host: ' + (error instanceof Error ? error.message : String(error)) + '\n');
  process.exit(2);
}

// A one-item fixture so a host can run one real cycle against the remote
// ledger. The scheduler and the source are injected, exactly as the host's
// contract expects; the arbitration is not: that is the authority's.
function fixture(item) {
  return {
    scheduler: {
      claim: (store, id, reviewHash) => ({ id, store, reviewHash }),
      settle: () => ({ state: 'settled', reason: null })
    },
    source: { ready: () => [item] },
    executor: { execute: async () => ({ outcome: 'ok', detail: { ran: true } }) }
  };
}

const rl = createInterface({ input: process.stdin });
const write = value => process.stdout.write(JSON.stringify(value) + '\n');

for await (const line of rl) {
  const command = line.trim();
  if (command === '') continue;
  let message;
  try { message = JSON.parse(command); } catch { write({ id: null, ok: false, error: 'INVALID_COMMAND' }); continue; }
  const { id, op } = message;
  try {
    if (op === 'acquire') {
      const grant = await host.acquire();
      write({ id, ok: true, body: { mandateId: grant.mandateId, hostId: grant.hostId, slot: grant.slot, fence: grant.fence } });
    } else if (op === 'release') {
      write({ id, ok: true, body: await host.releaseSlot(message.reason ?? 'DRILL_RELEASE') });
    } else if (op === 'cycle') {
      const item = message.item;
      if (!item || typeof item.id !== 'string' || typeof item.reviewHash !== 'string' || typeof item.tool !== 'string') {
        write({ id, ok: false, error: 'INVALID_CYCLE_ITEM' });
        continue;
      }
      const result = await host.cycle(fixture(item));
      write({ id, ok: true, body: result });
    } else if (op === 'reserve') {
      const result = await host.ledger.reserveAction({
        mandateId: message.mandateId,
        hostId: config.hostId,
        fence: message.fence,
        kind: message.kind ?? 'execute',
        target: message.target,
        bodyHash: message.bodyHash
      });
      write({ id, ok: true, body: result });
    } else if (op === 'settle') {
      const result = await host.ledger.settleAction({
        actionKey: message.actionKey,
        hostId: config.hostId,
        fence: message.fence,
        resultHash: message.resultHash ?? sha('settled')
      });
      write({ id, ok: true, body: result });
    } else if (op === 'actions') {
      write({ id, ok: true, body: await host.ledger.actions(message.mandateId) });
    } else if (op === 'grants') {
      write({ id, ok: true, body: await host.ledger.grants(message.mandateId) });
    } else if (op === 'verify') {
      write({ id, ok: true, body: (await host.verify()).ledger });
    } else if (op === 'mandate') {
      write({ id, ok: true, body: host.supervisor.active()?.id ?? null });
    } else if (op === 'close') {
      host.close();
      write({ id, ok: true, body: { closed: true } });
      break;
    } else {
      write({ id, ok: false, error: 'UNKNOWN_OP' });
    }
  } catch (error) {
    // A refusal from the authority is the ledger's own code; a transport
    // failure is `MANDATE_AUTHORITY_UNREACHABLE`. Both are reported, neither
    // is retried here.
    write({ id, ok: false, error: error instanceof Error ? error.message : 'HOST_OP_FAILED' });
  }
}