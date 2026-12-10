// Operator CLI for the business acceptance.
//
//   run [--dir <path>]   run the business mission acceptance and report
//   criteria             show the reviewed register and the business criteria
//
// The acceptance runs entirely on local deterministic tools. It reaches no
// network, consults no model and performs no external action, and the report
// says so rather than implying otherwise.
import { acceptBusinessMissionEndToEnd, BUSINESS_CRITERIA, readRegister } from './business-acceptance.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/business-acceptance-cli.mjs run [--dir <path>] | criteria';

function parseFlags(argv) {
  const flags = Object.create(null);
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) deny('INVALID_BUSINESS_FLAG');
    const name = item.slice(2);
    if (!/^[a-z][a-z-]{0,30}$/.test(name)) deny('INVALID_BUSINESS_FLAG');
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) deny('INVALID_BUSINESS_FLAG');
    flags[name] = value;
    index += 1;
  }
  return flags;
}

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);

  if (command === 'criteria') {
    if (extra.length) deny('INVALID_BUSINESS_COMMAND');
    say({ schema: 'eternyx-business-criteria-v1', register: readRegister(), criteria: BUSINESS_CRITERIA });
    return;
  }

  const flags = parseFlags(extra);
  if (command !== 'run') deny('INVALID_BUSINESS_COMMAND');
  const report = await acceptBusinessMissionEndToEnd(flags.dir ? { dir: flags.dir } : {});
  say(report);
  if (report.state !== 'passed') process.exitCode = 1;
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'BUSINESS_COMMAND_FAILED'); process.exitCode = 1; }
