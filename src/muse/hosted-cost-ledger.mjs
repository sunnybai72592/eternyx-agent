// The hosted cost ledger.
//
// The local ledger (`src/cost-ledger.mjs`) is one SQLite file on one machine.
// It enforces the financial limits — a mission's ceiling, a reservation, a
// settlement — outside model control, so a prompt cannot raise a limit or
// silence a spend. That part matters more than the storage, and this module
// keeps it exactly.
//
// What changes is where the ledger lives. A ledger in a file on one machine is
// a ledger that only that machine can enforce, and the mission's own charges
// live in a hosted database, so the two are reconciled by a comparison
// (`src/muse/hosted-cost-reconciliation.mjs`) rather than by one table. Here
// the ledger and the mission's charges are in the same database, and the
// reconciliation compares two records that were written independently.
//
// The rules, unchanged from the local ledger:
//
//   * the ceiling is established once per mission and can never be raised;
//   * a reservation that would exceed the ceiling is refused in the same
//     transaction that would have created it, so no partial state survives;
//   * a settlement above the reserved amount is refused rather than silently
//     charged;
//   * a charge can never exceed what was reserved, so the ledger cannot spend
//     money that was never committed;
//   * closing a mission settles the actual cost and releases the remainder,
//     and both are recorded, so the trail accounts for the whole reservation;
//   * amounts are integer micro-USD: no float rounding can produce a partial
//     or a negative charge.
//
// The account is **bound to the ledger** at creation rather than passed in
// with each call. The money belongs to a person, and two accounts in one
// tenant do not share a purse.
//
// The state changes happen under a row lock (`select ... for update`) inside a
// transaction, so two hosts reserving against the same mission at the same
// time cannot both pass the ceiling check: the second one waits and then sees
// the first one's reservation.
//
// What this does not close: this is where the money is recorded, not the thing
// that pays for it. Nothing here settles an invoice with a provider, so the
// settled amount is the amount the agent *claims* it spent, and a drift
// between that claim and a provider's bill is not visible here. It does not
// encrypt the rows at rest and it has no retention policy. It does not make
// the local ledger and this one interchangeable: they share the rules, but a
// mission that only ever touched the local ledger is not in this table, and
// the clock this ledger uses is the caller's, so two hosts with different
// clocks order their trail differently.

const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const scopeOK = v =>
  v !== null && typeof v === 'object' &&
  label(v.actor) && label(v.tenant);
const missionIdOK = v =>
  typeof v === 'string' && v.length >= 1 && v.length <= 64 && /^[A-Za-z0-9_-]+$/.test(v);

export const LEDGER_SCHEMA = 'eternyx_agent_ledger';
export const LEDGER_TABLES = Object.freeze({
  missions: LEDGER_SCHEMA + '.missions',
  charges: LEDGER_SCHEMA + '.charges'
});
export const MICRO = 1000000;

const number = v => (v === null || v === undefined ? 0 : Number(v));

export function createHostedCostLedger({ client, accountId, clock = Date.now } = {}) {
  if (!client) deny('CONNECTION_REQUIRED');
  if (typeof clock !== 'function') deny('INVALID_LEDGER_CONFIG');
  if (!label(accountId)) deny('INVALID_LEDGER_ACCOUNT');
  let closed = false;
  let lastMs = 0;

  const query = async (text, parameters = []) => {
    if (closed) deny('LEDGER_CLOSED');
    try {
      return await client.query(text, parameters);
    } catch (error) {
      deny(error && typeof error.message === 'string' ? error.message : 'LEDGER_QUERY_FAILED');
    }
  };

  const inTransaction = async fn => {
    if (closed) deny('LEDGER_CLOSED');
    return client.transaction(async tx => fn({
      query: async (text, parameters = []) => {
        try {
          return await tx.query(text, parameters);
        } catch (error) {
          deny(error && typeof error.message === 'string' ? error.message : 'LEDGER_QUERY_FAILED');
        }
      }
    }));
  };

  // The clock may not run backwards inside one ledger. It is the caller's
  // clock, so this is a local rule and not a rule two hosts share.
  const now = () => {
    const t = clock();
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER) || t < lastMs) deny('INVALID_CLOCK');
    lastMs = t;
    return t;
  };

  const missionRow = row => (row ? {
    missionId: row.mission_id,
    ceilingMicro: number(row.ceiling_micro),
    reservedMicro: number(row.reserved_micro),
    settledMicro: number(row.settled_micro),
    spentMicro: number(row.settled_micro),
    state: row.state
  } : null);

  const scope = value => {
    if (!scopeOK(value)) deny('INVALID_LEDGER_SCOPE');
    return [value.actor, value.tenant, accountId];
  };

  // Open a mission's money. The ceiling is established once and can never be
  // raised later: re-opening the same mission returns the ceiling it already
  // has, and a different ceiling is not a request that is honoured.
  const openMission = async (value, missionId, ceilingMicro) => {
    const key = scope(value);
    if (!missionIdOK(missionId)) deny('INVALID_MISSION_ID');
    if (!integer(ceilingMicro, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_COST_LIMIT');
    return inTransaction(async tx => {
      const at = now();
      const found = await tx.query(
        'select * from ' + LEDGER_TABLES.missions +
        ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4 for update',
        [...key, missionId]
      );
      if (found.rows.length) {
        const prior = missionRow(found.rows[0]);
        return Object.freeze({ missionId, ceilingMicro: prior.ceilingMicro, state: prior.state });
      }
      await tx.query(
        'insert into ' + LEDGER_TABLES.missions +
        ' (actor,tenant,account_id,mission_id,ceiling_micro,reserved_micro,settled_micro,state,created_at_ms,updated_at_ms)' +
        ' values ($1,$2,$3,$4,$5,0,0,\'open\',$6,$6)',
        [...key, missionId, ceilingMicro, at]
      );
      return Object.freeze({ missionId, ceilingMicro, state: 'open' });
    });
  };

  // The mission's row, under a lock, inside the caller's transaction.
  const locked = async (tx, key, missionId) => {
    const found = await tx.query(
      'select * from ' + LEDGER_TABLES.missions +
      ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4 for update',
      [...key, missionId]
    );
    if (!found.rows.length) deny('MISSION_NOT_OPEN');
    const row = missionRow(found.rows[0]);
    if (row.state !== 'open') deny('MISSION_NOT_OPEN');
    return row;
  };

  const record = (tx, key, missionId, amountMicro, kind, at) =>
    tx.query(
      'insert into ' + LEDGER_TABLES.charges +
      ' (actor,tenant,account_id,mission_id,amount_micro,kind,at_ms)' +
      ' values ($1,$2,$3,$4,$5,$6,$7)',
      [...key, missionId, amountMicro, kind, at]
    );

  // Reserve funds. A reservation that would exceed the ceiling is refused in
  // the same transaction that would have created it.
  const reserve = async (value, missionId, amountMicro) => {
    const key = scope(value);
    if (!integer(amountMicro, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_COST_AMOUNT');
    return inTransaction(async tx => {
      const at = now();
      const row = await locked(tx, key, missionId);
      if (row.reservedMicro + row.settledMicro + amountMicro > row.ceilingMicro) {
        deny('COST_LIMIT_EXCEEDED');
      }
      await tx.query(
        'update ' + LEDGER_TABLES.missions +
        ' set reserved_micro=reserved_micro+$5, updated_at_ms=$6' +
        ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4',
        [...key, missionId, amountMicro, at]
      );
      await record(tx, key, missionId, amountMicro, 'reserved', at);
      return Object.freeze({
        missionId,
        reservedMicro: amountMicro,
        remainingMicro: row.ceilingMicro - row.reservedMicro - row.settledMicro - amountMicro
      });
    });
  };

  // Settle a reservation at its actual cost. A settlement above the reserved
  // amount is refused rather than silently charged.
  const settle = async (value, missionId, amountMicro) => {
    const key = scope(value);
    if (!integer(amountMicro, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_COST_AMOUNT');
    return inTransaction(async tx => {
      const at = now();
      const row = await locked(tx, key, missionId);
      if (amountMicro > row.reservedMicro) deny('SETTLEMENT_EXCEEDS_RESERVATION');
      if (row.settledMicro + amountMicro > row.ceilingMicro) deny('COST_LIMIT_EXCEEDED');
      await tx.query(
        'update ' + LEDGER_TABLES.missions +
        ' set reserved_micro=0, settled_micro=settled_micro+$5, updated_at_ms=$6' +
        ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4',
        [...key, missionId, amountMicro, at]
      );
      if (amountMicro > 0) await record(tx, key, missionId, amountMicro, 'settled', at);
      return Object.freeze({ missionId, settledMicro: amountMicro, reservedMicro: 0 });
    });
  };

  // Spend money that was already committed for this mission. The charge can
  // never exceed the committed amount.
  const charge = async (value, missionId, amountMicro) => {
    const key = scope(value);
    if (!integer(amountMicro, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_COST_AMOUNT');
    return inTransaction(async tx => {
      const at = now();
      const row = await locked(tx, key, missionId);
      if (amountMicro > row.reservedMicro) deny('SETTLEMENT_EXCEEDS_RESERVATION');
      if (row.settledMicro + amountMicro > row.ceilingMicro) deny('COST_LIMIT_EXCEEDED');
      await tx.query(
        'update ' + LEDGER_TABLES.missions +
        ' set reserved_micro=reserved_micro-$5, settled_micro=settled_micro+$5, updated_at_ms=$6' +
        ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4',
        [...key, missionId, amountMicro, at]
      );
      if (amountMicro > 0) await record(tx, key, missionId, amountMicro, 'settled', at);
      return Object.freeze({
        missionId,
        chargedMicro: amountMicro,
        remainingMicro: row.reservedMicro - amountMicro
      });
    });
  };

  // Close a mission: settle the actual cost and return the unused part of the
  // reservation. Both are recorded, so the trail accounts for the whole
  // reservation.
  const closeMission = async (value, missionId, amountMicro) => {
    const key = scope(value);
    if (!integer(amountMicro, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_COST_AMOUNT');
    return inTransaction(async tx => {
      const at = now();
      const row = await locked(tx, key, missionId);
      if (amountMicro > row.reservedMicro) deny('SETTLEMENT_EXCEEDS_RESERVATION');
      if (row.settledMicro + amountMicro > row.ceilingMicro) deny('COST_LIMIT_EXCEEDED');
      const remainder = row.reservedMicro - amountMicro;
      await tx.query(
        'update ' + LEDGER_TABLES.missions +
        ' set reserved_micro=0, settled_micro=settled_micro+$5, state=\'settled\', updated_at_ms=$6' +
        ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4',
        [...key, missionId, amountMicro, at]
      );
      if (amountMicro > 0) await record(tx, key, missionId, amountMicro, 'settled', at);
      if (remainder > 0) await record(tx, key, missionId, remainder, 'released', at);
      return Object.freeze({
        missionId,
        settledMicro: amountMicro,
        releasedMicro: remainder,
        state: 'settled'
      });
    });
  };

  // Release an unused reservation without spending it.
  const release = async (value, missionId) => {
    const key = scope(value);
    return inTransaction(async tx => {
      const at = now();
      const row = await locked(tx, key, missionId);
      await tx.query(
        'update ' + LEDGER_TABLES.missions +
        ' set state=\'cancelled\', reserved_micro=0, updated_at_ms=$5' +
        ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4',
        [...key, missionId, at]
      );
      await record(tx, key, missionId, Math.max(row.reservedMicro, 1), 'released', at);
      return Object.freeze({
        missionId,
        releasedMicro: row.reservedMicro,
        state: 'cancelled'
      });
    });
  };

  const state = async (value, missionId) => {
    const key = scope(value);
    const found = await query(
      'select * from ' + LEDGER_TABLES.missions +
      ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4',
      [...key, missionId]
    );
    return found.rows.length ? Object.freeze(missionRow(found.rows[0])) : null;
  };

  // The money trail, in the order it happened.
  const charges = async (value, missionId) => {
    const key = scope(value);
    const found = await query(
      'select amount_micro, kind, at_ms from ' + LEDGER_TABLES.charges +
      ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4 order by id',
      [...key, missionId]
    );
    return found.rows.map(row => ({
      amountMicro: number(row.amount_micro),
      kind: row.kind,
      at: number(row.at_ms)
    }));
  };

  const totals = async value => {
    const key = scope(value);
    const found = await query(
      'select coalesce(sum(settled_micro),0) as spent, coalesce(sum(reserved_micro),0) as reserved, count(*) as n' +
      ' from ' + LEDGER_TABLES.missions +
      ' where actor=$1 and tenant=$2 and account_id=$3',
      key
    );
    const row = found.rows[0] || {};
    return {
      spentMicro: number(row.spent),
      reservedMicro: number(row.reserved),
      missions: number(row.n)
    };
  };

  // Every mission in the scope, with its own ceiling beside what it spent, so
  // an operator can check the ceiling claim instead of taking it on trust.
  const missions = async value => {
    const key = scope(value);
    const found = await query(
      'select mission_id, ceiling_micro, reserved_micro, settled_micro, state' +
      ' from ' + LEDGER_TABLES.missions +
      ' where actor=$1 and tenant=$2 and account_id=$3 order by created_at_ms, mission_id',
      key
    );
    return found.rows.map(row => {
      const reserved = number(row.reserved_micro);
      const settled = number(row.settled_micro);
      return {
        missionId: row.mission_id,
        ceilingMicro: number(row.ceiling_micro),
        reservedMicro: reserved,
        settledMicro: settled,
        spentMicro: settled,
        state: row.state,
        withinCeiling: reserved + settled <= number(row.ceiling_micro)
      };
    });
  };

  const close = () => { closed = true; };

  return Object.freeze({
    mode: 'hosted',
    accountId,
    openMission,
    reserve,
    settle,
    charge,
    closeMission,
    release,
    state,
    charges,
    totals,
    missions,
    close
  });
}
