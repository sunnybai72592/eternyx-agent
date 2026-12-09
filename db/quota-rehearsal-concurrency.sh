#!/usr/bin/env bash
# Only invoked against the workflow's disposable PostgreSQL service container.
set -euo pipefail
: "${PG_CONTAINER:?disposable CI service container required}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
reserve() {
  local product=$1
  docker exec -i "$PG_CONTAINER" psql -X -v ON_ERROR_STOP=1 -U postgres -d agent_ci -Atc \
    "SET ROLE eternyx_quota_rehearsal_owner; SELECT eternyx_quota_rehearsal.reserve_internal('$product','race-$product',0);" \
    >"$tmp/$product.out" 2>"$tmp/$product.err"
}
reserve agent & a=$!
reserve universe & b=$!
set +e
wait "$a"; ra=$?
wait "$b"; rb=$?
set -e
if [[ $ra == 0 && $rb != 0 ]]; then winner=agent; loser=universe
elif [[ $rb == 0 && $ra != 0 ]]; then winner=universe; loser=agent
else
  cat "$tmp"/*.out "$tmp"/*.err
  echo "Expected exactly one committed reservation" >&2; exit 1
fi
grep -F '"state": "reserved"' "$tmp/$winner.out"
grep -F 'QUOTA_CONCURRENCY_LIMIT' "$tmp/$loser.err"
docker exec -i "$PG_CONTAINER" psql -X -v ON_ERROR_STOP=1 -U postgres -d agent_ci <<'SQL'
DO $$ BEGIN
 IF (SELECT count(*) FROM eternyx_quota_rehearsal.attempts)<>1
 OR (SELECT count(*) FROM eternyx_quota_rehearsal.attempts WHERE state='reserved')<>1
 OR (SELECT count(*) FROM eternyx_quota_rehearsal.events)<>1 THEN
  RAISE EXCEPTION 'cross-session atomic admission failed';
 END IF;
END $$;
-- This isolated schema has never been deployed. Remove the committed fixture.
DROP SCHEMA eternyx_quota_rehearsal CASCADE;
SQL
echo 'Disposable PostgreSQL shared quota contention passed'
