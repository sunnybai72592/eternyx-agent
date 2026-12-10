// Operator CLI for the hosted execution store.
//
//   rehearse                       run the two-host takeover rehearsal
//   submit    --work <id> --objective <text>
//   claim     --work <id> --host <hostId>
//   renew     --work <id> --claim <claimId> --fence <n>
//   settle    --work <id> --claim <claimId> --fence <n> --result <text>
//   list
//   inspect   --work <id>
//   events    --work <id>
//
// The store path, the signing key and the principal token come from the
// environment, never from the command line, so that a shell history and a
// process listing do not carry the key or the token:
//
//   ETERNYX_HOSTED_STORE   path of the SQLite file
//   ETERNYX_HOSTED_KEY     hex of the principal signing key
//   ETERNYX_HOSTED_TOKEN   a signed principal token
//
// The tenant is taken from the verified principal. There is no flag for it:
// a caller cannot name a tenant it does not hold.
import { openHostedExecution } from './hosted-execution.mjs';
import { createPrincipalAuthority } from './principal.mjs';
import { rehearseHostedExecution } from './hosted-execution-rehearsal.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/hosted-execution-cli.mjs rehearse | submit | claim | renew | settle | list | inspect | events';

function parseFlags(argv) {
  const flags = Object.create(null);
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) { rest.push(item); continue; }
    const name = item.slice(2);
    if (!/^[a-z][a-z-]{0,30}$/.test(name)) deny('INVALID_HOSTED_EXECUTION_FLAG');
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) deny('INVALID_HOSTED_EXECUTION_FLAG');
    flags[name] = value;
    index += 1;
  }
  return { flags, rest };
}

function openFromEnvironment() {
  const path = process.env.ETERNYX_HOSTED_STORE;
  const keyHex = process.env.ETERNYX_HOSTED_KEY;
  const token = process.env.ETERNYX_HOSTED_TOKEN;
  if (!path) deny('ETERNYX_HOSTED_STORE_REQUIRED');
  if (!keyHex) deny('ETERNYX_HOSTED_KEY_REQUIRED');
  if (!token) deny('ETERNYX_HOSTED_TOKEN_REQUIRED');
  if (!/^[0-9a-f]{64,}$/i.test(keyHex)) deny('INVALID_ETERNYX_HOSTED_KEY');
  const authority = createPrincipalAuthority({ key: Buffer.from(keyHex, 'hex') });
  const store = openHostedExecution(path);
  return { store, authority, token };
}

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);

  if (command === 'rehearse') {
    if (extra.length) deny('INVALID_HOSTED_EXECUTION_COMMAND');
    const report = await rehearseHostedExecution();
    say(report);
    if (!report.passed) process.exitCode = 2;
    return;
  }

  const { flags } = parseFlags(extra);
  const opened = openFromEnvironment();
  const { store, authority, token } = opened;
  try {
    switch (command) {
      case 'submit':
        say(store.submit({ authority, token, workId: flags.work, objective: flags.objective }));
        return;
      case 'claim':
        say(store.claim({ authority, token, workId: flags.work, hostId: flags.host }));
        return;
      case 'renew':
        say(store.renew({ authority, token, workId: flags.work, claimId: flags.claim, fence: Number(flags.fence) }));
        return;
      case 'settle':
        say(store.settle({ authority, token, workId: flags.work, claimId: flags.claim, fence: Number(flags.fence), result: flags.result }));
        return;
      case 'list':
        say({ work: store.list({ authority, token }) });
        return;
      case 'inspect':
        say(store.inspect({ authority, token, workId: flags.work }));
        return;
      case 'events':
        say({ events: store.events({ authority, token, workId: flags.work }) });
        return;
      default:
        deny('INVALID_HOSTED_EXECUTION_COMMAND');
    }
  } finally {
    store.close();
  }
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'HOSTED_EXECUTION_COMMAND_FAILED'); process.exitCode = 1; }
