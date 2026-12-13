// The partition host.
//
// A host is a separate operating system process that reaches the authority
// over a real socket through its own proxy. It speaks newline-delimited JSON:
// it reads one command per line on stdin and writes one result per line on
// stdout. The parent decides when to cut the link; the host only ever knows
// what its socket tells it, which is the point — a host that cannot reach the
// authority cannot renew, and it must not pretend that it did.
//
// What this does not close: the host is a child process on the same machine
// and not a machine on another network, and its clock is the same clock as
// the authority's. It is a real process making real socket calls, and it is
// not a real remote host.
import { createInterface } from 'node:readline';

const [authorityUrl] = process.argv.slice(2);
if (!authorityUrl) {
  process.stderr.write('partition-host: an authority URL is required\n');
  process.exit(2);
}

const rl = createInterface({ input: process.stdin });
const write = value => process.stdout.write(JSON.stringify(value) + '\n');

async function call(path, body) {
  const response = await fetch(authorityUrl.replace(/\/$/, '') + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
  return { status: response.status, body: parsed };
}

for await (const line of rl) {
  const command = line.trim();
  if (command === '') continue;
  let message;
  try { message = JSON.parse(command); } catch { write({ id: null, ok: false, error: 'INVALID_COMMAND' }); continue; }
  const { id, op } = message;
  try {
    if (op === 'acquire') {
      const result = await call('/acquire', message);
      write({ id, ok: result.status === 200, status: result.status, body: result.body });
    } else if (op === 'renew') {
      const result = await call('/renew', message);
      write({ id, ok: result.status === 200, status: result.status, body: result.body });
    } else if (op === 'release') {
      const result = await call('/release', message);
      write({ id, ok: result.status === 200, status: result.status, body: result.body });
    } else if (op === 'settle') {
      const result = await call('/settle', message);
      write({ id, ok: result.status === 200, status: result.status, body: result.body });
    } else if (op === 'state') {
      const result = await call('/state', message);
      write({ id, ok: result.status === 200, status: result.status, body: result.body });
    } else {
      write({ id, ok: false, error: 'UNKNOWN_OP' });
    }
  } catch (error) {
    // A connection failure is a real failure: the link is down and the host
    // reports that it could not reach the authority, not that it did.
    write({ id, ok: false, error: 'CONNECTION_FAILED', detail: error && error.message ? error.message : String(error) });
  }
}
