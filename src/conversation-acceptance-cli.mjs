// Operator CLI for the conversational memory acceptance.
//
//   run      run the acceptance that measures whether a remembered turn stays
//            a record: recalled by meaning, refused when the bytes under the
//            index were changed, withheld whole when it is an instruction
//            aimed at the model, and never authority for anything
//   catalog  show the refusals this surface can make and the evidence flags
//
// The acceptance reaches no network, consults no model and contacts no
// external channel. The report says so rather than implying otherwise.
import { acceptConversationEndToEnd, runConversationAcceptance } from './conversation-acceptance.mjs';
import { openConversationalMemory, CONVERSATIONAL_MEMORY_SCHEMA, CONVERSATION_REFUSALS, TURN_ROLES, RECORD_TURN_CONSENT, USE_REMEMBERED_TURNS_CONSENT } from './conversational-memory.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/conversation-acceptance-cli.mjs run | catalog';

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (command === 'run') {
    if (extra.length) deny('INVALID_CONVERSATION_COMMAND');
    const report = await acceptConversationEndToEnd();
    say(report);
    if (report.state === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'catalog') {
    if (extra.length) deny('INVALID_CONVERSATION_COMMAND');
    // The catalog is read from an empty store: it describes what this surface
    // would do, and it never touches a live conversation.
    let body;
    try {
      const store = openConversationalMemory('/tmp/eternyx-conversation-catalog.db', {
        mode: 'local-rehearsal',
        scope: { actor: 'catalog', tenant: 'local' }
      });
      try {
        body = {
          schema: CONVERSATIONAL_MEMORY_SCHEMA,
          roles: TURN_ROLES,
          refusals: CONVERSATION_REFUSALS,
          consents: { record: RECORD_TURN_CONSENT, select: USE_REMEMBERED_TURNS_CONSENT },
          evidence: store.evidence()
        };
      } finally { store.close(); }
    } catch (error) {
      body = { refusal: error instanceof Error ? error.message : String(error) };
    }
    say(body);
    return;
  }
  deny('INVALID_CONVERSATION_COMMAND');
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'CONVERSATION_COMMAND_FAILED'); process.exitCode = 1; }
