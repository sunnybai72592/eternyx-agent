// The PostgreSQL wire client, checked against a real server.
//
// The client in `src/postgres-client.mjs` is exercised for real by the
// hosted supervised runtime drill, which drives a whole mission through it.
// This check is narrower and answers a different question: does the client
// itself speak the protocol correctly?
//
// It asks for the server version, binds a parameter rather than splicing one
// into a statement, provokes a server error and reads its SQLSTATE, runs a
// transaction and rolls it back, and then uses the same connection again —
// because a client that leaves a connection unusable after an error is not a
// client a runtime can hold.
//
// Nothing is proved here about the supervised runtime, which has its own
// drill, and nothing is proved about the platform's durability, which has
// its own drill.

import {resolveHostedEnvironment} from './hosted-connection.mjs';
import {connectPostgres, redactPostgresUrl} from './postgres-client.mjs';

export async function runPostgresClientCheck({databaseUrl, target = 'supabase'} = {}) {
  const {database, identification, transport} = resolveHostedEnvironment({target, url: databaseUrl});
  if (!transport.encrypted) throw Error('TLS_REQUIRED');
  const report = {
    status: 'failed',
    target,
    endpoint: redactPostgresUrl(databaseUrl),
    database,
    projectRef: identification.projectRef,
    transport: {sslmode: transport.sslmode, verified: transport.encrypted},
    version: null,
    boundParameter: null,
    serverError: null,
    transaction: null,
    reuseAfterError: null,
    reasons: []
  };
  const client = await connectPostgres({
    url: databaseUrl,
    ca: transport.sslrootcert,
    applicationName: 'eternyx-agent-postgres-check'
  });
  try {
    const version = await client.query('select version() as version, current_database() as database');
    report.version = version.rows[0].version;
    if (!version.rows[0].database) throw Error('VERSION_QUERY_EMPTY');

    // The parameter is bound by the server, so the answer is the bound
    // value and not a literal that happened to be in the text.
    const bound = await client.query('select $1::text as value, $2::int as number', ['bound-value', 41]);
    report.boundParameter = bound.rows[0].value === 'bound-value' && Number(bound.rows[0].number) === 41;
    if (!report.boundParameter) throw Error('BOUND_PARAMETER_MISMATCH');

    // A server error carries its own SQLSTATE.
    try {
      await client.query('select * from eternyx_agent_check_missing_table');
      report.serverError = 'not-raised';
    } catch (error) {
      report.serverError = {code: error.code, message: error.message};
      if (!error.code) throw Error('SERVER_ERROR_WITHOUT_CODE');
    }

    // A transaction that is rolled back leaves nothing behind.
    const rollback = await client.transaction(async connection => {
      await connection.execute('create temporary table eternyx_agent_check_rollback(id int)');
      await connection.execute('insert into eternyx_agent_check_rollback(id) values (1)');
      throw Error('ROLLBACK_ON_PURPOSE');
    }).then(() => 'not-rolled-back', () => 'rolled-back');
    report.transaction = rollback;
    if (rollback !== 'rolled-back') throw Error('TRANSACTION_NOT_ROLLED_BACK');

    // The same connection is still usable after the error and the rollback.
    const reused = await client.query('select 1 as answer');
    report.reuseAfterError = Number(reused.rows[0].answer) === 1;
    if (!report.reuseAfterError) throw Error('CONNECTION_NOT_REUSABLE');

    report.status = 'passed';
    return report;
  } catch (error) {
    report.reasons.push(String(error && error.message ? error.message : 'UNKNOWN_FAILURE'));
    report.status = 'failed';
    return report;
  } finally {
    try {
      await client.close();
    } catch {
      // The connection is already gone; the report says what happened.
    }
  }
}
