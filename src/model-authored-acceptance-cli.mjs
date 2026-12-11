// Operator CLI for the model-authored business acceptance.
//
//   run [--dir <path>]                        run the acceptance on recorded proposals
//   run --transport=local-model --model=<name> --port=<n> --confirm=<phrase>
//                                            run the acceptance over a real local model
//   analyse                                  show how the analyser judges each recorded plan
//
// The default run reaches no network, consults no model and performs no
// external action. It replays proposals that were recorded from a model, and
// the report says `authorKind: 'recorded-proposal'` and `modelCalls: 0` rather
// than implying that a model was consulted.
//
// The local-model run is opt-in and needs an explicit confirmation phrase,
// because it asks a local model to author the mission plan. A local model on
// IPv4 loopback is not a hosted provider, and the report says so.
import {mkdirSync} from 'node:fs';
import {
  acceptModelAuthoredMissionEndToEnd,
  DECLARED_TOOLS,
  RECORDED_PROPOSALS
} from './model-authored-acceptance.mjs';
import {analysePlan, PLAN_CRITIC_SYSTEM, PLAN_SYSTEM} from './model-authored-plan.mjs';
import {createOllamaAdapter} from './ollama.mjs';

const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/model-authored-acceptance-cli.mjs run [--dir <path>] [--transport=local-model --model=<name> --port=<n> --confirm=<phrase>] | analyse';
const CONFIRMATION = 'I_CONFIRM_OFFLINE_LOCAL_MODEL_AUTHORS_THE_PLAN';

// The flags.
//
// Both forms are accepted — `--transport local-model` and
// `--transport=local-model` — because the usage line documents the second
// one and an operator surface that rejects its own documented invocation is
// a surface that will be run wrongly.
function parseFlags(argv) {
  const flags = Object.create(null);
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) deny('INVALID_MODEL_PLAN_FLAG');
    const equals = item.indexOf('=');
    const name = equals === -1 ? item.slice(2) : item.slice(2, equals);
    if (!/^[a-z][a-z-]{0,30}$/.test(name)) deny('INVALID_MODEL_PLAN_FLAG');
    if (equals !== -1) {
      const value = item.slice(equals + 1);
      if (value.length === 0) deny('INVALID_MODEL_PLAN_FLAG');
      flags[name] = value;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) deny('INVALID_MODEL_PLAN_FLAG');
    flags[name] = value;
    index += 1;
  }
  return flags;
}

// The transport that asks a local model to author the plan.
//
// The plan prompt is an envelope: the objective is the objective, and the
// criteria, the source content and the declared tool list travel as context.
// The envelope says which role is speaking, so the author and the critic get
// their own instructions. The model is told the content is untrusted
// reference data, and the analyser checks its output either way.
function createLocalModelTransport({model, port, timeoutMs}) {
  const adapter = createOllamaAdapter({enabled: true, model, port, timeoutMs});
  return {
    kind: 'local-model',
    async complete(prompt) {
      const envelope = JSON.parse(prompt);
      const context = {
        criteria: envelope.criteria,
        content: envelope.content,
        tools: envelope.tools,
        ...(envelope.findings ? {findings: envelope.findings, reason: envelope.reason} : {})
      };
      return adapter.generate({
        system: envelope.role === 'critic' ? PLAN_CRITIC_SYSTEM : PLAN_SYSTEM,
        objective: envelope.objective,
        context: JSON.stringify(context)
      });
    }
  };
}

async function main(argv) {
  const [command, ...extra] = argv;
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (process.platform !== 'win32') process.umask(0o077);

  if (command === 'analyse') {
    if (extra.length) deny('INVALID_MODEL_PLAN_COMMAND');
    const judgements = Object.entries(RECORDED_PROPOSALS).map(([name, proposal]) => {
      const analysis = analysePlan(proposal, {allowedTools: DECLARED_TOOLS});
      return {name, accepted: analysis.accepted, reason: analysis.reason, findings: analysis.findings};
    });
    say({schema: 'eternyx-model-authored-analysis-v1', declaredTools: [...DECLARED_TOOLS], judgements});
    return;
  }

  const flags = parseFlags(extra);
  if (command !== 'run') deny('INVALID_MODEL_PLAN_COMMAND');
  // An operator who names a directory expects the run to use it. A
  // directory that does not exist yet is created rather than refused: the
  // operator named where the work should happen, not where it already does.
  const dir = flags.dir ? (mkdirSync(flags.dir, {recursive: true}), flags.dir) : undefined;
  if (flags.transport === undefined) {
    if (flags.model || flags.port || flags.confirm) deny('INVALID_MODEL_PLAN_COMMAND');
    const report = await acceptModelAuthoredMissionEndToEnd(dir ? {dir} : {});
    say(report);
    if (report.state !== 'passed') process.exitCode = 1;
    return;
  }
  if (flags.transport !== 'local-model') deny('INVALID_MODEL_PLAN_COMMAND');
  if (flags.confirm !== CONFIRMATION) deny('MODEL_PLAN_CONFIRMATION_REQUIRED');
  if (!flags.model) deny('MODEL_PLAN_MODEL_REQUIRED');
  const port = flags.port ? Number(flags.port) : 11434;
  if (!Number.isInteger(port) || port < 1 || port > 65535) deny('MODEL_PLAN_PORT_REQUIRED');
  const transport = createLocalModelTransport({model: flags.model, port});
  const report = await acceptModelAuthoredMissionEndToEnd({
    ...(dir ? {dir} : {}),
    transport
  });
  say(report);
  if (report.state !== 'passed') process.exitCode = 1;
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'MODEL_PLAN_COMMAND_FAILED'); process.exitCode = 1; }
