-- A mission that was mid-flight when the backup was taken must come back.
--
-- This is the acceptance half of the hosted backup and restore drill. The
-- backup has already been restored into a second schema on the same hosted
-- database by the time this script runs. The script proves that the restored
-- copy carries the same reviewed mission, that its durable checkpoint came
-- back unchanged, that the mission can only continue through an explicit
-- reviewed resume, that the task which was already verified is not run
-- again, and that the mission completes with the reviewed result.
--
-- The negative control is the point of the script. A restored checkpoint is
-- changed so that it disagrees with the reviewed graph, and the completion is
-- attempted with it. The server must refuse the completion. A restore that
-- can be tampered with and still complete a mission is not a restore.
--
-- The owner id, the mission id, the claim id, the new claim id and the name
-- of the restored schema are handed to the script as session settings, because
-- the check block is dollar quoted and a dollar quoted block is not
-- substituted. Reading the value back out of the session is the same fact,
-- read the same way, without a literal.
--
-- The script touches only the restored copy and reads the source. It leaves
-- the restored copy in a completed state, because the drill drops the whole
-- restored schema when the run ends.
\set ON_ERROR_STOP on
BEGIN;

SELECT set_config('eternyx.owner', :'owner', true);
SELECT set_config('eternyx.mission', :'mission', true);
SELECT set_config('eternyx.claim', :'claim', true);
SELECT set_config('eternyx.newclaim', :'newclaim', true);
SELECT set_config('eternyx.restore_schema', :'restore_schema', true);

DO $$
DECLARE
  r text := current_setting('eternyx.restore_schema');
  owner uuid := current_setting('eternyx.owner')::uuid;
  mission uuid := current_setting('eternyx.mission')::uuid;
  claim text := current_setting('eternyx.claim');
  newclaim text := current_setting('eternyx.newclaim');
  src eternyx_agent_supervised.objectives%ROWTYPE;
  source_receipt jsonb;
  restored_receipt jsonb;
  tampered jsonb;
  receipt_b jsonb;
  spec jsonb;
  output jsonb;
  input_hash text;
  output_hash text;
  claimed text;
  state text;
  count_a bigint;
  refused boolean := false;
BEGIN
  -- The source mission was mid-flight when the backup was taken.
  SELECT * INTO src FROM eternyx_agent_supervised.objectives WHERE id=mission;
  IF NOT FOUND THEN RAISE EXCEPTION 'the source mission is missing'; END IF;
  IF src.owner_id<>owner THEN RAISE EXCEPTION 'the source mission belongs to another owner'; END IF;
  IF src.state<>'running' THEN RAISE EXCEPTION 'the source mission is not mid-flight: %',src.state; END IF;
  IF src.claim_id IS DISTINCT FROM claim THEN RAISE EXCEPTION 'the source mission holds another claim'; END IF;

  -- The restored copy carries the same reviewed mission, with the same
  -- digests, in the same state, under the same claim.
  EXECUTE format(
    'SELECT count(*) FROM %I.objectives WHERE id=$1 AND owner_id=$2 AND graph_hash=$3 AND review_hash=$4 AND state=$5 AND claim_id=$6',
    r) INTO count_a USING mission, owner, src.graph_hash, src.review_hash, 'running', claim;
  IF count_a<>1 THEN RAISE EXCEPTION 'the restored mission does not match the source'; END IF;

  -- The durable checkpoint came back unchanged.
  SELECT receipt INTO source_receipt FROM eternyx_agent_supervised.task_checkpoints
   WHERE objective_id=mission AND task_id='a';
  IF source_receipt IS NULL THEN RAISE EXCEPTION 'the source mission has no checkpoint'; END IF;
  EXECUTE format('SELECT receipt FROM %I.task_checkpoints WHERE objective_id=$1 AND task_id=$2', r)
    INTO restored_receipt USING mission, 'a';
  IF restored_receipt IS NULL THEN RAISE EXCEPTION 'the restored mission lost its checkpoint'; END IF;
  IF restored_receipt::text<>source_receipt::text THEN
    RAISE EXCEPTION 'the restored checkpoint differs from the source';
  END IF;

  -- The receipt of the task that has not run yet, recomputed by the server
  -- from the reviewed graph in the restored copy.
  SELECT v.value INTO spec
    FROM jsonb_array_elements(src.graph->'tasks') AS v(value) WHERE v.value->>'id'='b';
  IF spec IS NULL THEN RAISE EXCEPTION 'the reviewed graph has no second task'; END IF;
  EXECUTE format('SELECT %I.expected_task_output($1)', r) INTO output USING spec;
  EXECUTE format('SELECT %I.digest($1)', r) INTO input_hash USING spec->'input';
  EXECUTE format('SELECT %I.digest($1)', r) INTO output_hash USING output;
  receipt_b := jsonb_build_object(
    'taskId','b',
    'tool',spec->>'tool',
    'inputHash',input_hash,
    'outputHash',output_hash,
    'output',output);

  -- The negative control. A restored checkpoint that disagrees with the
  -- reviewed graph must not be able to complete the mission.
  tampered := jsonb_set(source_receipt, '{output,sum}', to_jsonb(9999));
  EXECUTE format('UPDATE %I.task_checkpoints SET receipt=$3 WHERE objective_id=$1 AND task_id=$2', r)
    USING mission, 'a', tampered;
  BEGIN
    EXECUTE format('SELECT %I.settle($1,$2,$3,$4,$5)', r)
      USING owner, mission, claim, 'completed', jsonb_build_object('tasks', jsonb_build_array(tampered, receipt_b));
  EXCEPTION WHEN others THEN
    refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a tampered restore completed a mission'; END IF;

  -- The honest receipt goes back before the real resume, and the tampered one
  -- must be gone for good.
  EXECUTE format('UPDATE %I.task_checkpoints SET receipt=$3 WHERE objective_id=$1 AND task_id=$2', r)
    USING mission, 'a', source_receipt;
  EXECUTE format('SELECT receipt FROM %I.task_checkpoints WHERE objective_id=$1 AND task_id=$2', r)
    INTO restored_receipt USING mission, 'a';
  IF restored_receipt::text<>source_receipt::text THEN RAISE EXCEPTION 'the checkpoint was not restored'; END IF;

  -- The worker is lost, so the claim becomes interrupted. It never becomes
  -- cancelled and it never becomes a completed result.
  EXECUTE format('SELECT %I.settle($1,$2,$3,$4,$5)', r)
    USING owner, mission, claim, 'interrupted', 'null'::jsonb;
  EXECUTE format('SELECT state FROM %I.objectives WHERE id=$1', r) INTO state USING mission;
  IF state<>'interrupted' THEN RAISE EXCEPTION 'the restored claim did not become interrupted: %',state; END IF;

  -- Only an explicit reviewed resume continues the mission.
  EXECUTE format('SELECT %I.resume_review($1,$2,$3,$4)', r)
    USING owner, mission, src.review_hash, 120;
  EXECUTE format('SELECT state FROM %I.objectives WHERE id=$1', r) INTO state USING mission;
  IF state<>'approved' THEN RAISE EXCEPTION 'the resume did not approve the mission: %',state; END IF;

  -- A new worker claims it, and the claim is the new one.
  EXECUTE format('SELECT c.claimed->>''id'' FROM %I.claim_next($1,$2,$3) AS c(claimed)', r)
    INTO claimed USING owner, newclaim, 120;
  IF claimed IS DISTINCT FROM mission::text THEN RAISE EXCEPTION 'the resumed mission was not claimed: %',claimed; END IF;

  -- The task which was already verified is not run again. Its checkpoint is
  -- the one that came out of the backup.
  EXECUTE format('SELECT count(*) FROM %I.task_checkpoints WHERE objective_id=$1', r) INTO count_a USING mission;
  IF count_a<>1 THEN RAISE EXCEPTION 'the restored mission has % checkpoints, not 1',count_a; END IF;

  -- The remaining task is verified by the server, exactly as it was before
  -- the backup, and the mission settles with both reviewed receipts.
  EXECUTE format('SELECT %I.record_checkpoint($1,$2,$3,$4,$5,$6)', r)
    USING owner, mission, newclaim, 'b', receipt_b, 2;

  EXECUTE format('SELECT %I.settle($1,$2,$3,$4,$5)', r)
    USING owner, mission, newclaim, 'completed', jsonb_build_object('tasks', jsonb_build_array(source_receipt, receipt_b));

  EXECUTE format('SELECT state FROM %I.objectives WHERE id=$1', r) INTO state USING mission;
  IF state<>'completed' THEN RAISE EXCEPTION 'the restored mission did not complete: %',state; END IF;
  EXECUTE format('SELECT count(*) FROM %I.task_checkpoints WHERE objective_id=$1', r) INTO count_a USING mission;
  IF count_a<>2 THEN RAISE EXCEPTION 'the restored mission has % checkpoints, not 2',count_a; END IF;
  EXECUTE format('SELECT receipt FROM %I.task_checkpoints WHERE objective_id=$1 AND task_id=$2', r)
    INTO restored_receipt USING mission, 'a';
  IF restored_receipt::text<>source_receipt::text THEN
    RAISE EXCEPTION 'the first checkpoint was rewritten by the resume';
  END IF;
END $$;

SELECT 'Hosted backup restore acceptance passed' AS result;

COMMIT;
