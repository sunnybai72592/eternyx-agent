// The identities the hosted drills run as.
//
// A hosted drill needs an owner: the supervised runtime's objectives are
// bound to a row in the platform's own user table, and a row that is not
// there cannot own a mission. The platform's table and the rehearsal
// stand-in are not the same shape, so the fixture is built from what is
// really there rather than from an assumption.
//
// The token columns are written as empty strings rather than left null,
// because the platform's authentication service scans them into plain
// strings and a null in any of them fails the scan of the whole row.
//
// What this does not close: the identity is a platform row and nothing more.
// It carries no role, no credential and no session, and a drill that needs
// an authenticated operator proves nothing about authentication. That is
// Phase AD-2's job, and it is proved there.

export const HOSTED_IDENTITY_COLUMNS = Object.freeze({
  instance_id: "'00000000-0000-0000-0000-000000000000'::uuid",
  aud: "'authenticated'",
  role: "'authenticated'",
  email_confirmed_at: 'now()',
  created_at: 'now()',
  updated_at: 'now()',
  confirmation_token: "''",
  recovery_token: "''",
  email_change_token_new: "''",
  email_change: "''",
  phone_change: "''",
  phone_change_token: "''",
  reauthentication_token: "''"
});

// The columns the target's user table actually has.
export async function identityColumns(client) {
  const found = await client.query(
    "select column_name from information_schema.columns where table_schema='auth' and table_name='users'"
  );
  return new Set(found.rows.map(row => row.column_name));
}

// Create the identity if it is not there. An identity that was already there
// is not this run's to remove, so the caller is told which ones it created.
export async function provisionOwner(client, {id, label, suffix}) {
  const columns = await identityColumns(client);
  if (!columns.has('id')) throw Error('IDENTITY_TABLE_MISSING');
  const wanted = ['id'];
  const values = ['$1::uuid'];
  for (const [name, expression] of Object.entries(HOSTED_IDENTITY_COLUMNS)) {
    if (!columns.has(name)) continue;
    wanted.push(name);
    values.push(expression);
  }
  if (columns.has('email')) {
    wanted.push('email');
    values.push("'agent-drill-" + label + "-" + suffix + "@eternyx-agent.test'");
  }
  if (columns.has('raw_app_meta_data')) {
    wanted.push('raw_app_meta_data');
    values.push("'{}'::jsonb");
  }
  if (columns.has('raw_user_meta_data')) {
    wanted.push('raw_user_meta_data');
    values.push("'{}'::jsonb");
  }
  const statement = 'insert into auth.users (' + wanted.join(',') + ') values (' +
    values.join(',') + ') on conflict (id) do nothing';
  const before = await client.query('select id from auth.users where id=$1::uuid', [id]);
  await client.query(statement, [id]);
  return {created: before.rows.length === 0};
}

export async function removeOwner(client, id) {
  await client.query('delete from auth.users where id=$1::uuid', [id]);
}
