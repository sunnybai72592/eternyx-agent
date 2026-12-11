// Operator CLI for the external action acceptance.
//
//   run [--dir <path>]   run the acceptance that publishes a verified outcome
//   criteria             show the reviewed register and the business criteria
//   catalog              show what this system is allowed to reach
//
// The acceptance runs entirely on local deterministic tools against a fixture
// transport. It reaches no network, consults no model, and the report says so
// rather than implying otherwise: `networkUsed` is false because it is true.
import { mkdirSync } from 'node:fs';
import { acceptExternalBusinessMissionEndToEnd, DECLARED_ORIGIN } from './external-business-acceptance.mjs';
import { BUSINESS_CRITERIA, readRegister } from './business-acceptance.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/external-business-acceptance-cli.mjs run [--dir <path>] | criteria | catalog';

function parseFlags(argv) {
  const flags = Object.create(null);
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) deny('INVALID_EXTERNAL_FLAG');
    const equals = item.indexOf('=');
    let name;
    let value;
    if (equals === -1) {
      name = item.slice(2);
      value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) deny('INVALID_EXTERNAL_FLAG');
      index += 1;
    } else {
      name = item.slice(2, equals);
      value = item.slice(equals + 1);
      if (value.length === 0) deny('INVALID_EXTERNAL_FLAG');
    }
    if (!/^[a-z][a-z-]{0,30}$/.test(name)) deny('INVALID_EXTERNAL_FLAG');
    flags[name] = value;
  }
  return flags;
}

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);

  if (command === 'criteria') {
    if (extra.length) deny('INVALID_EXTERNAL_COMMAND');
    say({ schema: 'eternyx-business-criteria-v1', register: readRegister(), criteria: BUSINESS_CRITERIA });
    return;
  }

  if (command === 'catalog') {
    if (extra.length) deny('INVALID_EXTERNAL_COMMAND');
    say({
      schema: 'eternyx-external-origin-catalog-v1',
      origins: [{
        id: DECLARED_ORIGIN.id,
        origin: DECLARED_ORIGIN.origin,
        paths: [...DECLARED_ORIGIN.paths],
        methods: [...DECLARED_ORIGIN.methods],
        credentialId: DECLARED_ORIGIN.credentialId,
        rateLimit: { ...DECLARED_ORIGIN.rateLimit }
      }]
    });
    return;
  }

  const flags = parseFlags(extra);
  if (command !== 'run') deny('INVALID_EXTERNAL_COMMAND');
  // A directory that does not exist yet is created rather than refused: the
  // usage line documents the flag and an operator surface that rejects its own
  // documented invocation is one that gets run wrongly.
  if (flags.dir) mkdirSync(flags.dir, { recursive: true });
  const report = await acceptExternalBusinessMissionEndToEnd(flags.dir ? { dir: flags.dir } : {});
  say(report);
  if (report.state !== 'passed') process.exitCode = 1;
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'EXTERNAL_COMMAND_FAILED'); process.exitCode = 1; }
