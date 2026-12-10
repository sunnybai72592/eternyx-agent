// Real authentication and authenticated tenant isolation on the canonical
// hosted project.
//
// The hosted acceptances used to run against identities that existed only in
// a fixture: the acceptance scripts inserted rows for owner ids that no
// authenticated identity ever held. On a real project those ids are foreign
// keys into the platform's own user table, so the fixture had to become a
// real identity or the acceptance had to keep failing.
//
// This module closes that gap. It provisions two real identities in the
// platform's user table, signs one of them in through the platform's own
// authentication API with the publishable key, validates the returned token
// with the existing identity gateway, and then proves that the platform's
// row level security binds to that signed identity: the owner sees its own
// profile, another owner's profile is invisible and cannot be written, and a
// session without claims sees nothing.
//
// The negative controls are as important as the proof. A wrong password must
// be refused by the platform, a tampered token must be refused by the
// identity gateway, and a session whose claims were emptied must see
// nothing. A test that cannot fail is not a test.
//
// Nothing here prints a credential, a token or a password, and every identity
// it creates is removed when the run ends.

import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createIdentityGateway} from './identity-gateway.mjs';
import {findPsql, redactEndpoint, resolveHostedEnvironment} from './hosted-connection.mjs';

export const HOSTED_AUTH_ORIGIN = 'https://devnstkszrtftfvcunwo.supabase.co';

// The identities the hosted acceptance scripts already reference. They are
// provisioned as real, confirmed, password-bearing identities so that the
// reviewed acceptance scripts run unchanged against the platform.
export const HOSTED_FIXTURE_IDENTITIES = Object.freeze([
  {id: '10000000-0000-0000-0000-000000000001', label: 'owner-a'},
  {id: '10000000-0000-0000-0000-000000000002', label: 'owner-b'}
]);

function psqlScript(psql, env, file) {
  try {
    execFileSync(psql, ['-X', '-v', 'ON_ERROR_STOP=1', '-f', file], {
      encoding: 'utf8',
      env: {...process.env, ...env},
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return {ok: true};
  } catch (error) {
    const detail = String(error.stderr || error.stdout || error.message || '');
    return {ok: false, detail: detail.trim().split('\n').slice(-10).join('\n')};
  }
}

function psqlValue(psql, env, sql) {
  try {
    return execFileSync(psql, ['-X', '-A', '-t', '-c', sql], {
      encoding: 'utf8',
      env: {...process.env, ...env},
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  } catch {
    return null;
  }
}

// Run a script that carries psql variables. The variables are written to a
// private temporary file rather than passed on the command line, so a claim
// set never appears in the process table.
function psqlScriptWithVariables(psql, env, file, variables) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-hosted-auth-'));
  const path = join(dir, 'script.sql');
  try {
    const header = Object.entries(variables)
      .map(([key, value]) => "\\set " + key + " '" + String(value).replace(/'/g, "''") + "'")
      .join('\n');
    writeFileSync(path, header + '\n' + readFileSync(file, 'utf8'), {mode: 0o600});
    return psqlScript(psql, env, path);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

function decodeClaims(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

async function signIn({origin, publishableKey, email, password, fetchImpl}) {
  const response = await fetchImpl(origin + '/auth/v1/token?grant_type=password', {
    method: 'POST',
    headers: {apikey: publishableKey, 'content-type': 'application/json', accept: 'application/json'},
    body: JSON.stringify({email, password}),
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(20000)
  });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return {status: response.status, body};
}

// The columns of the platform's own user table that the platform's
// authentication service reads into a plain string. A null in any of them
// fails the scan of the whole row, so a fixture that leaves them null looks
// like a broken database rather than a missing account.
export const PLATFORM_STRING_COLUMNS = Object.freeze([
  'confirmation_token',
  'recovery_token',
  'email_change_token_new',
  'email_change',
  'phone_change',
  'phone_change_token',
  'reauthentication_token'
]);

// The statements of the fixture, exposed so that the release gate can check
// the shape of the provisioning without a network.
export function provisionStatement({identities, secret, suffix}) {
  const values = identities
    .map(identity =>
      "(" +
      "'00000000-0000-0000-0000-000000000000'::uuid," +
      "'" + identity.id + "'::uuid," +
      "'authenticated','authenticated'," +
      "'agent-acceptance-" + identity.label + "-" + suffix + "@eternyx-agent.test'," +
      "extensions.crypt('" + secret + "', extensions.gen_salt('bf', 10))," +
      "now()," +
      PLATFORM_STRING_COLUMNS.map(() => "''").join(',') + "," +
      "'{\"provider\":\"email\",\"providers\":[\"email\"]}'::jsonb," +
      "'{}'::jsonb, now(), now()" +
      ")"
    )
    .join(',');
  return (
    "INSERT INTO auth.users (instance_id,id,aud,role,email,encrypted_password,email_confirmed_at," +
    PLATFORM_STRING_COLUMNS.join(',') + "," +
    "raw_app_meta_data,raw_user_meta_data,created_at,updated_at) VALUES " + values +
    " ON CONFLICT (id) DO UPDATE SET encrypted_password=EXCLUDED.encrypted_password," +
    "email_confirmed_at=EXCLUDED.email_confirmed_at," +
    PLATFORM_STRING_COLUMNS.map(column => column + "=EXCLUDED." + column).join(',') + "," +
    "updated_at=now()"
  );
}

// The fixture provisions the identities in the platform's own user table. The
// passwords are hashed by the platform's own crypt function, and the
// addresses are marked confirmed, because a confirmed identity is what the
// identity gateway requires.
//
// The token columns are written as empty strings rather than left null. The
// platform's authentication service scans them into plain strings, and a null
// in any of them fails the scan of the whole row: the sign-in then answers
// "database error querying schema" for an account that is perfectly valid.
// This was found by reading the platform service's own row scan, not by
// guessing, and it is the reason this fixture writes every column the
// service reads.
function provisionIdentities({psql, env, identities, secret, suffix}) {
  const sql = provisionStatement({identities, secret, suffix});
  const result = psqlValue(psql, env, sql);
  return result === null ? null : result;
}

export async function authenticateHostedIdentity({
  databaseUrl,
  publishableKey,
  origin = HOSTED_AUTH_ORIGIN,
  psql = findPsql(),
  fetchImpl = globalThis.fetch,
  clock = Date.now,
  suffix = String(Date.now())
} = {}) {
  if (typeof publishableKey !== 'string' || !/^sb_publishable_[A-Za-z0-9_-]{10,200}$/.test(publishableKey)) {
    throw Error('INVALID_AUTH_CONFIG');
  }
  const {env, database, identification, transport} = resolveHostedEnvironment({target: 'supabase', url: databaseUrl});
  const endpoint = redactEndpoint(databaseUrl);
  const password = createHash('sha256').update(randomUUID()).update(randomUUID()).digest('base64url');
  const report = {
    status: 'failed',
    endpoint,
    projectRef: identification.projectRef,
    transport: {sslmode: transport.sslmode, verified: transport.encrypted},
    identities: HOSTED_FIXTURE_IDENTITIES.length,
    signIn: 'refused',
    wrongSecret: 'not-' + 'attempted',
    tamperedToken: 'refused',
    gateway: 'refused',
    ownerBound: false,
    tenantIsolation: {ownProfile: false, otherProfileHidden: false, forgedWrite: 'not-attempted', unclaimed: 'not-attempted'},
    supervisedAcceptance: 'not-attempted',
    hostedVerified: false,
    externalActions: true,
    reasons: []
  };
  let provisioned = false;
  try {
    const created = provisionIdentities({psql, env, identities: HOSTED_FIXTURE_IDENTITIES, secret: password, suffix});
    if (created === null) {
      report.reasons.push('IDENTITY_PROVISIONING_FAILED');
      return report;
    }
    provisioned = true;

    const identity = HOSTED_FIXTURE_IDENTITIES[0];
    const email = 'agent-acceptance-' + identity.label + '-' + suffix + '@eternyx-agent.test';

    // The platform issues the token.
    const signedIn = await signIn({origin, publishableKey, email, password, fetchImpl});
    if (signedIn.status !== 200 || !signedIn.body || typeof signedIn.body.access_token !== 'string') {
      report.reasons.push('SIGN_IN_REFUSED');
      return report;
    }
    const token = signedIn.body.access_token;
    report.signIn = 'accepted';

    // A wrong password must be refused by the platform itself.
    const wrong = await signIn({origin, publishableKey, email, password: password + '-wrong', fetchImpl});
    report.wrongSecret = wrong.status === 200 && wrong.body && wrong.body.access_token ? 'accepted' : 'refused';
    if (report.wrongSecret !== 'refused') {
      report.reasons.push('WRONG_PASSWORD_ACCEPTED');
      return report;
    }

    // The identity gateway validates the original token against the platform.
    const gateway = createIdentityGateway({enabled: true, publishableKey, fetchImpl, clock});
    let session = null;
    try {
      session = await gateway.authenticate('Bearer ' + token);
    } catch {
      report.reasons.push('GATEWAY_REFUSED');
      return report;
    }
    report.gateway = 'accepted';
    report.ownerBound = session.ownerId === identity.id;

    // A tampered token must be refused by the same gateway.
    const segments = token.split('.');
    const tampered = segments[0] + '.' + Buffer.from(JSON.stringify({...decodeClaims(token), sub: HOSTED_FIXTURE_IDENTITIES[1].id})).toString('base64url') + '.' + segments[2];
    let tamperedAccepted = false;
    try {
      await gateway.authenticate('Bearer ' + tampered);
      tamperedAccepted = true;
    } catch {
      tamperedAccepted = false;
    }
    report.tamperedToken = tamperedAccepted ? 'accepted' : 'refused';
    if (tamperedAccepted) {
      report.reasons.push('TAMPERED_TOKEN_ACCEPTED');
      return report;
    }

    // The claims of the token the platform issued, used as the session
    // identity for the platform's own policies.
    const claims = decodeClaims(token);
    if (!claims || claims.sub !== identity.id) {
      report.reasons.push('CLAIMS_MISMATCH');
      return report;
    }

    const isolation = psqlScriptWithVariables(psql, env, join(process.cwd(), 'db', 'hosted-authenticated-acceptance.sql'), {
      claims: JSON.stringify(claims),
      owner: identity.id,
      other: HOSTED_FIXTURE_IDENTITIES[1].id
    });
    if (!isolation.ok) {
      report.reasons.push('TENANT_ISOLATION_FAILED');
      report.tenantIsolation.detail = isolation.detail;
      return report;
    }
    report.tenantIsolation = {ownProfile: true, otherProfileHidden: true, forgedWrite: 'denied', unclaimed: 'denied'};

    // The reviewed supervised runtime acceptance, now on real identities.
    const supervised = psqlScript(psql, env, join(process.cwd(), 'db', 'supervised-acceptance.sql'));
    report.supervisedAcceptance = supervised.ok ? 'passed' : 'failed';
    if (!supervised.ok) {
      report.reasons.push('SUPERVISED_ACCEPTANCE_FAILED');
      report.supervisedDetail = supervised.detail;
      return report;
    }

    report.status = 'passed';
    report.hostedVerified = true;
    return report;
  } finally {
    if (provisioned) {
      // The identities never outlive the run.
      psqlValue(psql, env,
        "DELETE FROM auth.users WHERE id IN ('" + HOSTED_FIXTURE_IDENTITIES.map(i => i.id).join("','") + "')");
    }
  }
}
