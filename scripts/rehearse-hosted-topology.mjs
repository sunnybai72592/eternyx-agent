import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

// The hosted topology rehearsal.
//
// The tenant separation is the leg that was never exercised: the hosted
// posture proves that no API role reaches the Agent schemas, so there were
// no tenant rows and therefore no separation to prove. This rehearsal builds
// the tenant schema on a disposable local PostgreSQL, gives a weak
// application role access to it and then asks the role to do the two things
// an application does: read its tenant's rows and write a row.
//
// It never touches a hosted project. The report it returns says so.
const root = fileURLToPath(new URL('../', import.meta.url));
function findBinaries() {
  const candidates = ['/usr/lib/postgresql/17/bin', '/usr/lib/postgresql/16/bin', '/usr/lib/postgresql/15/bin', '/usr/pgsql-17/bin', '/usr/local/pgsql/bin'];
  for (const dir of candidates) if (existsSync(join(dir, 'initdb')) && existsSync(join(dir, 'pg_ctl'))) return dir;
  for (const dir of ['/usr/bin', '/usr/local/bin']) if (existsSync(join(dir, 'initdb')) && existsSync(join(dir, 'pg_ctl'))) return dir;
  return null;
}
function run(bin, args, opts = {}) { return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }); }

export function rehearseTopology({ keep = false } = {}) {
  const bin = findBinaries();
  if (!bin) return { status: 'skipped', reason: 'no local PostgreSQL server binaries' };
  const data = mkdtempSync(join(tmpdir(), 'eternyx-topology-rehearsal-'));
  const socket = mkdtempSync(join(tmpdir(), 'eternyx-topology-sock-'));
  const port = '55433';
  const env = { ...process.env, PGHOST: socket, PGPORT: port, PGUSER: 'postgres', PGDATABASE: 'postgres' };
  const psql = join(bin, 'psql');
  const cleanup = () => {
    try { run(join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', 'stop'], { env }); } catch {}
    if (!keep) { rmSync(data, { recursive: true, force: true }); rmSync(socket, { recursive: true, force: true }); }
  };
  try {
    run(join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '--no-sync', '-E', 'UTF8', '--locale=C']);
    run(join(bin, 'pg_ctl'), ['-D', data, '-l', join(data, 'server.log'), '-o', `-k ${socket} -p ${port} -c listen_addresses=''`, '-w', 'start'], { env, stdio: 'ignore' });
    const psqlRun = file => run(psql, ['-X', '-v', 'ON_ERROR_STOP=1', '-f', file], { env });
    const query = sql => run(psql, ['-X', '-A', '-t', '-c', sql], { env }).trim();
    // The hosted fixture provides the API roles the posture is written against.
    psqlRun(join(root, 'db', 'hosted-rehearsal-fixture.sql'));
    // The tenant candidate and its acceptance, which is where the separation
    // is actually proved.
    psqlRun(join(root, 'db', 'hosted-tenant-candidate.sql'));
    psqlRun(join(root, 'db', 'hosted-tenant-acceptance.sql'));
    const tables = query("SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='eternyx_agent_tenant' AND c.relkind='r'");
    if (tables !== '1') throw Error('TENANT_TABLE_COUNT_' + tables);
    const policies = query("SELECT count(*) FROM pg_policies WHERE schemaname='eternyx_agent_tenant'");
    if (policies !== '1') throw Error('TENANT_POLICY_COUNT_' + policies);
    const leaked = query("SELECT count(*) FROM pg_roles r WHERE r.rolname IN ('anon','authenticated','service_role') AND (has_schema_privilege(r.rolname,'eternyx_agent_tenant','USAGE') OR has_table_privilege(r.rolname,'eternyx_agent_tenant.records','SELECT,INSERT,UPDATE,DELETE'))");
    if (leaked !== '0') throw Error('TENANT_LEAK');
    return { status: 'passed', tenantSchema: 'eternyx_agent_tenant', separation: 'row-level-security', hostedVerified: false };
  } catch (e) {
    return { status: 'failed', error: e.message, detail: String(e.stderr || ''), hostedVerified: false };
  } finally { cleanup(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = rehearseTopology();
  if (result.status === 'failed') { console.error('Hosted topology rehearsal failed: ' + result.error + '\n' + result.detail); process.exitCode = 1; }
  else if (result.status === 'skipped') console.log('Hosted topology rehearsal skipped: ' + result.reason);
  else console.log('Hosted topology rehearsal passed: tenant separation proved on a disposable PostgreSQL; hosted project not exercised');
}
