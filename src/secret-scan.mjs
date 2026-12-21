// The credential scanner.
//
// A credential is a secret that has to be attached to an outbound request and
// must not appear anywhere else: not in a file in the repository, not in a
// log line, not in a published image, not in a build context.
//
// This module is the one place that decides what "looks like a credential"
// means. It is a pure function over text: it reads bytes and reports
// findings. It never reads the filesystem, never opens a network and never
// holds a key.
//
// Two rules govern the shape of a finding.
//
//   * **A finding never carries the secret.** It carries the rule that
//     matched, the line it was on and the column it started at. A scanner
//     that printed the value it found would put the secret into the next log
//     line, the next report and the next ticket — the scan would create the
//     very leak it was sent to look for. So the value is never in the
//     finding, and the finding is safe to write down.
//   * **A finding is a shape, not a proof.** A pattern that matches is a
//     reason to look at that line, not a statement that the line holds a
//     live credential. The rules are deliberately narrow: a value must look
//     like a key rather than merely be assigned to a variable called
//     `password`. That keeps the scan quiet enough to be run on every
//     change, which is the only way a scan is worth having.
//
// What this does not close: a scanner that matches known shapes cannot find a
// credential in a shape it does not know, a credential that was encoded
// before it was written down, or a credential that is correct by accident.
// It also cannot tell a live credential from a fixture, so a finding is a
// place to look and never a verdict. It says nothing about a secret that was
// already committed and later removed: the history is not the working tree.
export const SECRET_SCAN_SCHEMA = 'eternyx-secret-scan-v1';

const deny = code => { throw Error(code); };

// A value that only looks like a secret because it is a word.
const PLACEHOLDERS = new Set([
  'redacted', 'example', 'placeholder', 'changeme', 'change-me', 'none', 'null',
  'undefined', 'secret', 'password', 'token', 'yourkey', 'your-key', 'notasecret',
  'xxxxxxxx', '0000000000000000', 'test', 'dummy', 'fixture', 'sample'
]);

// A secret-looking value.
//
// The shape is deliberately strict: long enough to be a key, and mixing
// upper case, lower case and digits. A random key has all three. A word, an
// identifier, a snake-case constant and a deliberately fake fixture usually
// do not, and the repository is full of the last two — a scanner that flagged
// every one of them would be switched off on the first day, and a scanner
// that is switched off proves nothing.
function looksLikeSecret(value) {
  if (typeof value !== 'string') return false;
  if (value.length < 12 || value.length > 512) return false;
  if (!/[A-Z]/.test(value) || !/[a-z]/.test(value) || !/[0-9]/.test(value)) return false;
  if (PLACEHOLDERS.has(value.toLowerCase())) return false;
  if (/^(?:x+|\*+|0+)$/i.test(value)) return false;
  return true;
}

// A password inside a connection URL is held to the same shape, one notch
// shorter, because a connection string is written with a password that is
// sometimes a word and the word case is what tells a fixture from a key.
function looksLikePassword(value) {
  if (typeof value !== 'string') return false;
  if (value.length < 10 || value.length > 512) return false;
  if (!/[A-Z]/.test(value) || !/[a-z]/.test(value) || !/[0-9]/.test(value)) return false;
  return true;
}

// The rules. Each one names a shape a credential is commonly written in.
//
// `id` is stable and is what a report refers to. `pattern` is a global
// regular expression with the secret in capture group 1, if it has one; the
// capture is used to decide whether the match is a real shape and is then
// discarded, never reported.
export const SECRET_SCAN_RULES = Object.freeze([
  {
    id: 'database-url-password',
    kind: 'database-url-with-password',
    pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|redis|mongodb(?:\+srv)?):\/\/[^\s:@/"']+:([^\s:@/"']+)@/gi,
    value: looksLikePassword
  },
  {
    id: 'bearer-token',
    kind: 'bearer-token',
    pattern: /\b[Bb]earer\s+([A-Za-z0-9._~+/=-]{16,})/g,
    value: looksLikeSecret
  },
  {
    id: 'jwt',
    kind: 'json-web-token',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
  },
  {
    id: 'provider-api-key',
    kind: 'provider-api-key',
    pattern: /\bsk[-_](?:live|test|proj)?[-_]?([A-Za-z0-9]{20,})\b/g,
    value: looksLikeSecret
  },
  {
    id: 'github-token',
    kind: 'github-token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g
  },
  {
    id: 'aws-access-key',
    kind: 'aws-access-key-id',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g
  },
  {
    id: 'google-api-key',
    kind: 'google-api-key',
    pattern: new RegExp('\\bAI' + 'za[0-9A-Za-z_-]{35}\\b', 'g')
  },
  {
    id: 'slack-token',
    kind: 'slack-token',
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g
  },
  {
    id: 'private-key-block',
    kind: 'private-key-block',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g
  },
  {
    id: 'assigned-secret',
    kind: 'assigned-secret',
    pattern: /\b(?:password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|credential)\b["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{16,})/gi,
    value: looksLikeSecret
  }
]);

const LINE_STARTS = [0];

function lineIndex(text) {
  LINE_STARTS.length = 0;
  LINE_STARTS.push(0);
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) LINE_STARTS.push(index + 1);
  }
  return LINE_STARTS;
}

function positionOf(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - starts[low] + 1 };
}

// The scan.
//
// `text` is anything: a file, a log line, a report. The result is a list of
// findings, each one naming the rule, the line and the column and nothing
// else. The matched value is never part of the result.
export function scanForCredentials(text, { label = 'text' } = {}) {
  if (typeof text !== 'string') deny('INVALID_SCAN_INPUT');
  if (typeof label !== 'string' || label.length > 512) deny('INVALID_SCAN_LABEL');
  const starts = lineIndex(text);
  const findings = [];
  for (const rule of SECRET_SCAN_RULES) {
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match;
    while ((match = pattern.exec(text)) !== null) {
      if (match[0].length === 0) { pattern.lastIndex += 1; continue; }
      const captured = match[1];
      if (rule.value && !rule.value(captured)) continue;
      if (rule.value === undefined && captured !== undefined && !looksLikeSecret(captured)) continue;
      const where = positionOf(starts, match.index);
      findings.push({
        rule: rule.id,
        kind: rule.kind,
        label,
        line: where.line,
        column: where.column
      });
      if (pattern.lastIndex <= match.index) pattern.lastIndex = match.index + 1;
    }
  }
  findings.sort((a, b) => a.line - b.line || a.column - b.column || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
  return {
    schema: SECRET_SCAN_SCHEMA,
    label,
    scannedCharacters: text.length,
    findings
  };
}

// Whether a scan found anything. A caller that only wants the answer uses
// this; a caller that wants to show the caller where looks at `findings`.
export function containsCredential(text, options = {}) {
  return scanForCredentials(text, options).findings.length > 0;
}

// A short, safe description of a finding, for a report. It names the rule and
// the place and never the value.
export function describeFinding(finding) {
  if (!finding || typeof finding !== 'object') deny('INVALID_FINDING');
  return finding.kind + ' at ' + finding.label + ':' + finding.line + ':' + finding.column + ' (' + finding.rule + ')';
}
