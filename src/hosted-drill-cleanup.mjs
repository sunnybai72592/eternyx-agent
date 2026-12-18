// Cleanup that is verified, and that cannot be swallowed.
//
// A drill that leaves the rehearsal database dirty is a drill that has
// changed the thing it was measuring, and a drill that *reports success*
// while its cleanup failed is worse than one that fails: it claims a state
// the database is not in.
//
// So cleanup here has three rules:
//
//   * it deletes only the records that belong to *this* drill, named by the
//     drill's own stamp, never a whole table and never another drill's rows;
//   * it is verified by an independent read-back — the rows are counted again
//     after the delete, from the same connection, and the count must be zero
//     — rather than assumed from the delete's own return value;
//   * the caller computes the final verdict *after* the cleanup has run, so
//     a cleanup failure can never be reported as a pass.
//
// What this does not close: it verifies the rows it deleted and the schemas
// it dropped are gone, by reading the database back. It does not verify that
// nothing *else* was written to the database during the drill — a concurrent
// writer's rows are not this drill's rows, and are deliberately left alone.
// It does not repair a failed cleanup; it reports the failure so an
// operator can act on it.

/**
 * @typedef {{label:string,sql:string,parameters?:unknown[]}} CleanupStep
 */

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run the cleanup steps and verify them by reading the rows back.
 *
 * @param {object} client a PostgreSQL client with `query` and `execute`
 * @param {object} options
 * @param {CleanupStep[]} options.deletes the rows to delete, scoped to this drill
 * @param {CleanupStep[]} options.verifications the read-back counts, each expected to be zero
 * @param {string[]} options.drops the schemas to drop, only the ones the drill created
 * @returns {Promise<{status:'complete'|'failed',verified:boolean,removed:number,remaining:number,reasons:string[],detail:object}>}
 */
export async function runVerifiedCleanup(client, { deletes = [], verifications = [], drops = [] } = {}) {
  const reasons = [];
  const detail = { deleted: 0, droppedSchemas: [], remaining: null, verifiedCounts: [] };
  if (!client) {
    return { status: 'failed', verified: false, removed: 0, remaining: null, reasons: ['NO_CONNECTION_FOR_CLEANUP'], detail };
  }
  let removed = 0;
  try {
    for (const step of deletes) {
      const result = await client.query(step.sql, step.parameters || []);
      const count = Number(result?.rowCount ?? result?.rows?.length ?? 0);
      removed += Number.isFinite(count) ? count : 0;
    }
    detail.deleted = removed;
  } catch (error) {
    reasons.push('CLEANUP_STEP_FAILED_' + failure(error));
  }
  // The read-back is independent of the delete: the rows are counted again,
  // and a delete that silently did nothing must not pass as a cleanup. It
  // runs before the schemas are dropped, because a dropped schema cannot be
  // counted in.
  for (const check of verifications) {
    try {
      const result = await client.query(check.sql, check.parameters || []);
      const count = Number(result?.rows?.[0]?.count ?? 0);
      detail.verifiedCounts.push({ label: check.label, count });
      if (count !== 0) reasons.push('CLEANUP_LEFT_ROWS_' + check.label + '_' + count);
    } catch (error) {
      reasons.push('CLEANUP_VERIFICATION_FAILED_' + check.label + '_' + failure(error));
    }
  }
  detail.remaining = detail.verifiedCounts.reduce((total, entry) => total + entry.count, 0);
  // The schemas the drill created are dropped last, and their absence is read
  // back too: a drop that silently did nothing must not pass as a cleanup.
  // The name is checked before it reaches the statement: a schema name is
  // not a parameter in `drop schema`, so it has to be a name and nothing else.
  for (const schema of drops) {
    if (typeof schema !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema)) {
      reasons.push('CLEANUP_SCHEMA_NAME_REFUSED_' + String(schema));
      continue;
    }
    try {
      await client.execute('drop schema if exists ' + schema + ' cascade;');
      detail.droppedSchemas.push(schema);
      const found = await client.query(
        "select count(*)::int as count from pg_namespace where nspname = $1",
        [schema]
      );
      const count = Number(found?.rows?.[0]?.count ?? 0);
      detail.verifiedCounts.push({ label: 'schema:' + schema, count });
      if (count !== 0) reasons.push('CLEANUP_LEFT_SCHEMA_' + schema);
    } catch (error) {
      reasons.push('CLEANUP_DROP_FAILED_' + schema + '_' + failure(error));
    }
  }
  const status = reasons.length === 0 ? 'complete' : 'failed';
  return { status, verified: status === 'complete', removed, remaining: detail.remaining, reasons, detail };
}

/**
 * Calculate the drill's final verdict, after the cleanup has run.
 *
 * The verdict is deliberately not a property of the work alone: a drill whose
 * cleanup failed has not proved what it claims, because the database it
 * measured is not the database it left behind. So the verdict depends on the
 * work, on the cleanup and on the reasons, and a failure in any of them is a
 * failure of the drill.
 *
 * @param {object} report the drill's report, mutated in place
 * @param {{status:string,verified:boolean,reasons:string[]}} cleanup the cleanup result
 * @returns {object} the report
 */
export function finalizeDrillReport(report, cleanup) {
  report.cleanup = cleanup.status;
  report.cleanupVerified = cleanup.verified === true;
  for (const reason of cleanup.reasons || []) report.reasons.push(reason);
  const passed =
    report.reasons.length === 0 &&
    report.workCompleted === true &&
    cleanup.status === 'complete' &&
    cleanup.verified === true;
  report.status = passed ? 'passed' : 'failed';
  report.hostedVerified = passed;
  return report;
}
