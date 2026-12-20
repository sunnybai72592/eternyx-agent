import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DEFAULT_HOSTED_BASE_URL,
  DEFAULT_HOSTED_MODEL,
  DEFAULT_HOSTED_HOSTS
} from './hosted-provider.mjs';
import { runHostedModelDrill } from './hosted-model-drill.mjs';

// The hosted model drill, on the command line.
//
// This is the only entry point that reaches a provider on another network.
// It dispatches only when it is told to: `--live` or ETERNYX_HOSTED_LIVE=1 is
// required, so a rehearsal cannot silently become a real request.
//
// The key is read from the environment and never printed, never written to
// the evidence and never passed on a command line.
const live = process.argv.includes('--live') || process.env.ETERNYX_HOSTED_LIVE === '1';

function hosts() {
  const raw = process.env.ETERNYX_HOSTED_ALLOWED_HOSTS;
  if (!raw) return [...DEFAULT_HOSTED_HOSTS];
  return raw.split(',').map(value => value.trim()).filter(Boolean);
}

function number(raw, fallback) {
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const report = await runHostedModelDrill({
  live,
  baseUrl: process.env.ETERNYX_HOSTED_BASE_URL || DEFAULT_HOSTED_BASE_URL,
  model: process.env.ETERNYX_HOSTED_MODEL || DEFAULT_HOSTED_MODEL,
  apiKey: process.env.ETERNYX_HOSTED_API_KEY || null,
  allowedHosts: hosts(),
  timeoutMs: number(process.env.ETERNYX_HOSTED_TIMEOUT_MS, 60000),
  objective: process.env.ETERNYX_HOSTED_OBJECTIVE || undefined
});

const outIndex = process.argv.indexOf('--out');
if (outIndex > -1 && process.argv[outIndex + 1]) {
  const target = process.argv[outIndex + 1];
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
  console.log('Evidence written to ' + target);
}
console.log(JSON.stringify(report, null, 2));
if (report.status !== 'passed') process.exitCode = 1;
