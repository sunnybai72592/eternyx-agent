-- A reviewed mission, left mid-flight on the canonical hosted database.
--
-- The mission is created, approved, claimed and given its first durable
-- checkpoint, and it is then left alone. It is the state a backup has to
-- capture: a reviewed objective that a worker was running, with one task
-- already verified and durably recorded.
--
-- The script takes the owner id, the event id and the claim id as psql
-- variables. They are substituted into ordinary statements, which is where
-- psql substitutes them; the dollar quoted blocks in this file do not exist
-- for that reason.
--
-- The script writes rows and it does not clean them up: the drill that runs
-- it removes the mission when the run ends, because the mission is evidence
-- while the drill runs and must not outlive it.
\set ON_ERROR_STOP on
BEGIN;

SELECT eternyx_agent_supervised.create_review(:'owner', :'event', 1,
  '{"objective":"Hosted backup and restore drill","tasks":[{"id":"a","tool":"math.sum","input":{"values":[2,3]},"dependsOn":[]},{"id":"b","tool":"math.sum","input":{"values":[10,20]},"dependsOn":["a"]}]}'::jsonb
) AS objective \gset

SELECT review_hash AS mission_hash
  FROM eternyx_agent_supervised.objectives WHERE id=:'objective' \gset

SELECT eternyx_agent_supervised.approve_review(:'owner', :'objective', :'mission_hash', 120);

SELECT eternyx_agent_supervised.claim_next(:'owner', :'claim', 120) IS NOT NULL AS claimed \gset

-- The first task is verified by the server itself: the receipt is recomputed
-- against the reviewed graph and the recomputation is what is stored, so the
-- checkpoint cannot hold a value the reviewed graph does not imply.
WITH spec AS (
  SELECT v.value AS task
    FROM eternyx_agent_supervised.objectives o,
      LATERAL jsonb_array_elements(o.graph->'tasks') AS v(value)
   WHERE o.id=:'objective' AND v.value->>'id'='a'
), computed AS (
  SELECT spec.task, eternyx_agent_supervised.expected_task_output(spec.task) AS output FROM spec
), receipt AS (
  SELECT jsonb_build_object(
           'taskId','a',
           'tool',task->>'tool',
           'inputHash',eternyx_agent_supervised.digest(task->'input'),
           'outputHash',eternyx_agent_supervised.digest(output),
           'output',output) AS value
    FROM computed
)
SELECT eternyx_agent_supervised.record_checkpoint(:'owner', :'objective', :'claim', 'a', receipt.value, 1)
  FROM receipt;

COMMIT;
