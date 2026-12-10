-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/supervised-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
--
-- The supervised runtime is the durable backend of the Agent: reviewed
-- objectives, per-task checkpoints, a cancellation ledger and two fixed
-- running slots. A slot is released only by the same transaction that writes
-- the terminal objective state, so replacement work is never admitted before
-- durable settlement. A worker loss becomes 'interrupted', never 'cancelled'
-- and never a completed result. A resume requires a fresh explicit review.
CREATE SCHEMA eternyx_agent_supervised;
REVOKE ALL ON SCHEMA eternyx_agent_supervised FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_supervised REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;

-- One reviewed objective. The graph is the exact reviewed manifest, so a
-- resumed run can only ever continue the graph that was approved.
CREATE TABLE eternyx_agent_supervised.objectives (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 event_id text NOT NULL CHECK (event_id ~ '^[A-Za-z0-9_-]{1,64}$'),
 priority integer NOT NULL CHECK (priority BETWEEN 0 AND 2),
 graph jsonb NOT NULL CHECK (jsonb_typeof(graph)='object' AND octet_length(graph::text)<=65536),
 graph_hash text NOT NULL CHECK (graph_hash ~ '^[0-9a-f]{64}$'),
 review_hash text NOT NULL CHECK (review_hash ~ '^[0-9a-f]{64}$'),
 state text NOT NULL DEFAULT 'awaiting_review'
   CHECK (state IN ('awaiting_review','approved','running','completed','failed','cancelled','expired','interrupted')),
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now(),
 -- The claim token identifies the owning worker process. It is cleared only by
 -- a durable terminal settlement.
 claim_id text CHECK (claim_id IS NULL OR claim_id ~ '^[0-9]{1,10}:[0-9a-f-]{36}$'),
 lease_until timestamptz,
 result jsonb,
 error text,
 UNIQUE(owner_id,event_id),
 UNIQUE(owner_id,id,review_hash)
);

-- Durable per-task checkpoints. A checkpoint exists only for a task whose
-- receipt was independently recomputed against the reviewed graph.
CREATE TABLE eternyx_agent_supervised.task_checkpoints (
 objective_id uuid NOT NULL REFERENCES eternyx_agent_supervised.objectives(id) ON DELETE CASCADE,
 task_id text NOT NULL CHECK (task_id ~ '^[A-Za-z0-9_-]{1,64}$'),
 receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=8192),
 thread_id integer NOT NULL CHECK (thread_id > 0),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(objective_id,task_id)
);

-- The cancellation ledger. A request is durable before any worker observes
-- it. It is acknowledged only after the terminal state is committed, and it is
-- abandoned when the worker was lost, because a lost worker never confirmed
-- a cancellation.
CREATE TABLE eternyx_agent_supervised.cancellations (
 objective_id uuid PRIMARY KEY REFERENCES eternyx_agent_supervised.objectives(id) ON DELETE CASCADE,
 owner_id uuid NOT NULL,
 state text NOT NULL CHECK (state IN ('requested','acknowledged','abandoned')),
 requested_at timestamptz NOT NULL DEFAULT now(),
 acknowledged_at timestamptz,
 CHECK ((state='acknowledged')=(acknowledged_at IS NOT NULL))
);

-- Two fixed running slots for the whole database. A slot is held by the claim
-- row and is released in the same transaction as the terminal settlement.
CREATE TABLE eternyx_agent_supervised.slots (
 slot integer PRIMARY KEY CHECK (slot IN (1,2)),
 objective_id uuid UNIQUE REFERENCES eternyx_agent_supervised.objectives(id) ON DELETE CASCADE,
 claim_id text,
 claimed_at timestamptz,
 CHECK ((objective_id IS NULL)=(claim_id IS NULL))
);
INSERT INTO eternyx_agent_supervised.slots(slot) VALUES (1),(2);

CREATE INDEX objectives_owner_state ON eternyx_agent_supervised.objectives(owner_id,state,priority DESC,created_at,id);
CREATE INDEX objectives_running ON eternyx_agent_supervised.objectives(state) WHERE state='running';
CREATE INDEX checkpoints_objective ON eternyx_agent_supervised.task_checkpoints(objective_id);
CREATE INDEX cancellations_owner ON eternyx_agent_supervised.cancellations(owner_id,requested_at);

ALTER TABLE eternyx_agent_supervised.objectives ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_supervised.task_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_supervised.cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_supervised.slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_supervised.objectives FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_supervised.task_checkpoints FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_supervised.cancellations FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_supervised.slots FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_supervised FROM PUBLIC, anon, authenticated, service_role;

-- Canonical digest for this schema. This is the PostgreSQL canonical form of
-- the manifest, not the ECMAScript JSON.stringify digest used by the local
-- rehearsal store, so the two digests are not interchangeable.
CREATE FUNCTION eternyx_agent_supervised.digest(p_value jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT encode(sha256(convert_to(p_value::text,'UTF8')),'hex') $$;

-- Independent recomputation of the expected output of a reviewed task. This
-- establishes result correctness, not worker identity.
CREATE FUNCTION eternyx_agent_supervised.expected_task_output(p_task jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE txt text; qry text; ws text:=U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\000A\2028\2029\000B\000C\200D\000E\000F\3000\FEFF'; total numeric; hits bigint; n integer; mn numeric; mx numeric;
BEGIN
 IF p_task->>'tool'='math.sum' THEN
  SELECT coalesce(sum((value::text)::numeric),0) INTO total FROM jsonb_array_elements(p_task->'input'->'values');
  RETURN jsonb_build_object('sum',total);
 ELSIF p_task->>'tool'='math.summary' THEN
  SELECT count(*),coalesce(sum((value::text)::numeric),0),min((value::text)::numeric),max((value::text)::numeric)
   INTO n,total,mn,mx FROM jsonb_array_elements(p_task->'input'->'values');
  RETURN jsonb_build_object('count',n,'sum',total,'min',mn,'max',mx);
 ELSIF p_task->>'tool'='text.stats' THEN
  txt:=p_task->'input'->>'text';
  RETURN jsonb_build_object('characters',char_length(txt),'words',regexp_count(translate(txt,ws,repeat(' ',char_length(ws))),'[^ ]+'),'lines',CASE WHEN txt='' THEN 0 ELSE 1+regexp_count(txt,E'\r\n|\r|\n') END);
 ELSIF p_task->>'tool'='text.find' THEN
  txt:=p_task->'input'->>'text'; qry:=p_task->'input'->>'query';
  -- The number of non-overlapping occurrences of a literal, counted the way
  -- the local tool counts them: the shortest text that remains after every
  -- occurrence is removed, divided by the length of the query.
  hits:=(char_length(txt)-char_length(replace(txt,qry,'')))/NULLIF(char_length(qry),0);
  RETURN jsonb_build_object('count',hits);
 ELSE RAISE EXCEPTION 'TOOL_DENIED';
 END IF;
END $$;

-- Structural validation of a reviewed graph: bounded task count, fixed tool
-- registry, unique labels, resolvable dependencies and no dependency cycle.
CREATE FUNCTION eternyx_agent_supervised.validate_graph(p_graph jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE t jsonb; v jsonb; dep text; ids text[]:=ARRAY[]::text[];
BEGIN
 IF p_graph IS NULL OR jsonb_typeof(p_graph)<>'object' THEN RETURN false; END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(p_graph))<>2 OR NOT (p_graph ?& ARRAY['objective','tasks']) THEN RETURN false; END IF;
 IF jsonb_typeof(p_graph->'objective') IS DISTINCT FROM 'string' OR length(btrim(p_graph->>'objective')) NOT BETWEEN 1 AND 2000 OR octet_length(p_graph->>'objective')>8000 THEN RETURN false; END IF;
 IF jsonb_typeof(p_graph->'tasks') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
 IF jsonb_array_length(p_graph->'tasks') NOT BETWEEN 1 AND 8 THEN RETURN false; END IF;
 FOR t IN SELECT value FROM jsonb_array_elements(p_graph->'tasks') LOOP
  IF jsonb_typeof(t)<>'object' THEN RETURN false; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(t))<>4 OR NOT (t ?& ARRAY['id','tool','input','dependsOn']) THEN RETURN false; END IF;
  IF jsonb_typeof(t->'id') IS DISTINCT FROM 'string' OR (t->>'id') !~ '^[A-Za-z0-9_-]{1,64}$' OR (t->>'id')=ANY(ids) THEN RETURN false; END IF;
  ids:=array_append(ids,t->>'id');
  IF jsonb_typeof(t->'tool') IS DISTINCT FROM 'string' OR jsonb_typeof(t->'input') IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF jsonb_typeof(t->'dependsOn') IS DISTINCT FROM 'array' OR jsonb_array_length(t->'dependsOn')>7 THEN RETURN false; END IF;
  FOR dep IN SELECT value FROM jsonb_array_elements_text(t->'dependsOn') LOOP
   IF dep !~ '^[A-Za-z0-9_-]{1,64}$' THEN RETURN false; END IF;
  END LOOP;
  IF (SELECT count(DISTINCT value) FROM jsonb_array_elements_text(t->'dependsOn'))<>jsonb_array_length(t->'dependsOn') THEN RETURN false; END IF;
  IF t->>'tool'='math.sum' THEN
   IF jsonb_typeof(t->'input'->'values') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
   IF jsonb_array_length(t->'input'->'values')>1000 THEN RETURN false; END IF;
   FOR v IN SELECT value FROM jsonb_array_elements(t->'input'->'values') LOOP
    IF jsonb_typeof(v)<>'number' THEN RETURN false; END IF;
    IF (v::text)::numeric<>trunc((v::text)::numeric) OR abs((v::text)::numeric)>1000000000 THEN RETURN false; END IF;
   END LOOP;
   ELSIF t->>'tool'='text.stats' THEN
    IF jsonb_typeof(t->'input'->'text') IS DISTINCT FROM 'string' OR length(t->'input'->>'text')>20000 OR octet_length(t->'input'->>'text')>20000 THEN RETURN false; END IF;
   ELSIF t->>'tool'='text.find' THEN
    IF jsonb_typeof(t->'input'->'text') IS DISTINCT FROM 'string' OR length(t->'input'->>'text')>20000 OR octet_length(t->'input'->>'text')>20000 THEN RETURN false; END IF;
    IF jsonb_typeof(t->'input'->'query') IS DISTINCT FROM 'string' OR length(t->'input'->>'query')<1 OR length(t->'input'->>'query')>256 THEN RETURN false; END IF;
   ELSIF t->>'tool'='math.summary' THEN
    IF jsonb_typeof(t->'input'->'values') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    IF jsonb_array_length(t->'input'->'values')<1 OR jsonb_array_length(t->'input'->'values')>1000 THEN RETURN false; END IF;
    FOR v IN SELECT value FROM jsonb_array_elements(t->'input'->'values') LOOP
     IF jsonb_typeof(v)<>'number' THEN RETURN false; END IF;
     IF (v::text)::numeric<>trunc((v::text)::numeric) OR abs((v::text)::numeric)>1000000000 THEN RETURN false; END IF;
    END LOOP;
   ELSE RETURN false; END IF;
 END LOOP;
 -- Every dependency must resolve to a task of the same graph.
 FOR t IN SELECT value FROM jsonb_array_elements(p_graph->'tasks') LOOP
  FOR dep IN SELECT value FROM jsonb_array_elements_text(t->'dependsOn') LOOP
   IF NOT (dep=ANY(ids)) OR dep=t->>'id' THEN RETURN false; END IF;
  END LOOP;
 END LOOP;
 -- A dependency cycle would make the reviewed graph unrunnable.
 IF EXISTS (
  WITH RECURSIVE edges AS (
   SELECT x.task->>'id' AS child, d AS parent
    FROM jsonb_array_elements(p_graph->'tasks') AS x(task)
    CROSS JOIN LATERAL jsonb_array_elements_text(x.task->'dependsOn') d
  ), reach(node,ancestor) AS (
   SELECT child,parent FROM edges
   UNION
   SELECT r.node,e.parent FROM reach r JOIN edges e ON e.child=r.ancestor
  )
  SELECT 1 FROM reach WHERE node=ancestor
 ) THEN RETURN false; END IF;
 RETURN true;
END $$;

-- Create a reviewed objective. Nothing is executed and no grant is issued.
CREATE FUNCTION eternyx_agent_supervised.create_review(p_owner uuid,p_event_id text,p_priority integer,p_graph jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE mid uuid; ts timestamptz:=clock_timestamp();
BEGIN
 IF p_owner IS NULL OR p_event_id IS NULL OR p_event_id !~ '^[A-Za-z0-9_-]{1,64}$' THEN RAISE EXCEPTION 'INVALID_REVIEW'; END IF;
 IF p_priority IS NULL OR p_priority NOT BETWEEN 0 AND 2 THEN RAISE EXCEPTION 'INVALID_REVIEW'; END IF;
 IF NOT eternyx_agent_supervised.validate_graph(p_graph) THEN RAISE EXCEPTION 'INVALID_GRAPH'; END IF;
 INSERT INTO eternyx_agent_supervised.objectives(owner_id,event_id,priority,graph,graph_hash,review_hash,state,created_at,expires_at,updated_at)
 VALUES(p_owner,p_event_id,p_priority,p_graph,eternyx_agent_supervised.digest(p_graph),
   eternyx_agent_supervised.digest(jsonb_build_object('eventId',p_event_id,'priority',p_priority,'graph',p_graph)),
   'awaiting_review',ts,ts+interval '5 minutes',ts)
 ON CONFLICT(owner_id,event_id) DO UPDATE SET event_id=excluded.event_id
 RETURNING id INTO mid;
 RETURN mid;
END $$;

-- Approve a reviewed objective for a bounded window. The approval is bound to
-- the exact graph digest, so a changed graph can never be approved by hash.
CREATE FUNCTION eternyx_agent_supervised.approve_review(p_owner uuid,p_objective uuid,p_hash text,p_ttl_seconds integer)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE o eternyx_agent_supervised.objectives%ROWTYPE; ts timestamptz:=clock_timestamp();
BEGIN
 IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 300 THEN RAISE EXCEPTION 'INVALID_TTL'; END IF;
 SELECT * INTO o FROM eternyx_agent_supervised.objectives WHERE owner_id=p_owner AND id=p_objective FOR UPDATE;
 IF NOT FOUND OR o.state<>'awaiting_review' THEN RAISE EXCEPTION 'REVIEW_DENIED'; END IF;
 IF p_hash IS DISTINCT FROM o.review_hash THEN RAISE EXCEPTION 'REVIEW_DENIED'; END IF;
 IF o.review_hash IS DISTINCT FROM eternyx_agent_supervised.digest(jsonb_build_object('eventId',o.event_id,'priority',o.priority,'graph',o.graph)) THEN RAISE EXCEPTION 'REVIEW_DENIED'; END IF;
 IF ts>=o.expires_at THEN RAISE EXCEPTION 'REVIEW_EXPIRED'; END IF;
 UPDATE eternyx_agent_supervised.objectives SET state='approved',updated_at=ts,expires_at=ts+make_interval(secs=>p_ttl_seconds) WHERE id=p_objective;
END $$;

-- Claim the next approved objective into one of the two fixed slots.
-- The claim and the slot are taken in one transaction, so two supervisors
-- cannot hold the same slot and an expired claim keeps its slot until an
-- explicit, reviewed recovery.
CREATE FUNCTION eternyx_agent_supervised.claim_next(p_owner uuid,p_claim_id text,p_lease_seconds integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE o eternyx_agent_supervised.objectives%ROWTYPE; s record; ts timestamptz:=clock_timestamp();
BEGIN
 IF p_claim_id IS NULL OR p_claim_id !~ '^[0-9]{1,10}:[0-9a-f-]{36}$' THEN RAISE EXCEPTION 'INVALID_CLAIM'; END IF;
 IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 300 THEN RAISE EXCEPTION 'INVALID_LEASE'; END IF;
 SELECT * INTO o FROM eternyx_agent_supervised.objectives
  WHERE owner_id=p_owner AND state='approved' AND expires_at>ts
  ORDER BY priority DESC,created_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO s FROM eternyx_agent_supervised.slots WHERE objective_id IS NULL ORDER BY slot FOR UPDATE SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RAISE EXCEPTION 'SLOTS_EXHAUSTED'; END IF;
 UPDATE eternyx_agent_supervised.objectives SET state='running',claim_id=p_claim_id,lease_until=ts+make_interval(secs=>p_lease_seconds),updated_at=ts WHERE id=o.id;
 UPDATE eternyx_agent_supervised.slots SET objective_id=o.id,claim_id=p_claim_id,claimed_at=ts WHERE slot=s.slot;
 RETURN jsonb_build_object('id',o.id,'slot',s.slot,'graph',o.graph,'graphHash',o.graph_hash,'reviewHash',o.review_hash,'deadline',ts+make_interval(secs=>p_lease_seconds));
END $$;

-- Record a durable checkpoint of one verified task. Only the current claim
-- owner may write, so a recovered claim can never accept a late checkpoint.
-- The receipt is recomputed against the reviewed graph before it is stored.
CREATE FUNCTION eternyx_agent_supervised.record_checkpoint(p_owner uuid,p_objective uuid,p_claim_id text,p_task_id text,p_receipt jsonb,p_thread_id integer)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE o eternyx_agent_supervised.objectives%ROWTYPE; task jsonb;
BEGIN
 IF p_task_id IS NULL OR p_task_id !~ '^[A-Za-z0-9_-]{1,64}$' THEN RAISE EXCEPTION 'INVALID_CHECKPOINT'; END IF;
 IF p_thread_id IS NULL OR p_thread_id<1 THEN RAISE EXCEPTION 'INVALID_CHECKPOINT'; END IF;
 IF p_receipt IS NULL OR jsonb_typeof(p_receipt)<>'object' THEN RAISE EXCEPTION 'INVALID_CHECKPOINT'; END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(p_receipt))<>5 OR NOT (p_receipt ?& ARRAY['taskId','tool','inputHash','outputHash','output']) THEN RAISE EXCEPTION 'INVALID_CHECKPOINT'; END IF;
 IF p_receipt->>'taskId' IS DISTINCT FROM p_task_id THEN RAISE EXCEPTION 'INVALID_CHECKPOINT'; END IF;
 SELECT * INTO o FROM eternyx_agent_supervised.objectives WHERE owner_id=p_owner AND id=p_objective FOR UPDATE;
 IF NOT FOUND OR o.state<>'running' OR o.claim_id IS DISTINCT FROM p_claim_id THEN RAISE EXCEPTION 'CLAIM_NOT_OWNED'; END IF;
 SELECT value INTO task FROM jsonb_array_elements(o.graph->'tasks') WHERE value->>'id'=p_task_id;
 IF NOT FOUND OR task->>'tool' IS DISTINCT FROM p_receipt->>'tool' THEN RAISE EXCEPTION 'INVALID_CHECKPOINT'; END IF;
 IF p_receipt->'output' IS DISTINCT FROM eternyx_agent_supervised.expected_task_output(task) THEN RAISE EXCEPTION 'INVALID_CHECKPOINT'; END IF;
 IF p_receipt->>'inputHash' IS DISTINCT FROM eternyx_agent_supervised.digest(task->'input') THEN RAISE EXCEPTION 'INVALID_CHECKPOINT'; END IF;
 IF p_receipt->>'outputHash' IS DISTINCT FROM eternyx_agent_supervised.digest(p_receipt->'output') THEN RAISE EXCEPTION 'INVALID_CHECKPOINT'; END IF;
 INSERT INTO eternyx_agent_supervised.task_checkpoints(objective_id,task_id,receipt,thread_id)
 VALUES(p_objective,p_task_id,p_receipt,p_thread_id)
 ON CONFLICT(objective_id,task_id) DO UPDATE SET receipt=excluded.receipt,thread_id=excluded.thread_id,created_at=now();
END $$;

-- Terminal settlement of a claim. The slot is released by this same
-- transaction, so replacement work is admitted afterwards and never before.
-- A 'interrupted' settlement keeps the checkpoints and abandons a pending
-- cancellation, because a lost worker never confirmed one.
CREATE FUNCTION eternyx_agent_supervised.settle(p_owner uuid,p_objective uuid,p_claim_id text,p_outcome text,p_result jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE o eternyx_agent_supervised.objectives%ROWTYPE; ts timestamptz:=clock_timestamp(); ids text[]; item jsonb; task jsonb;
BEGIN
 IF p_outcome IS NULL OR p_outcome NOT IN ('completed','failed','interrupted','cancelled') THEN RAISE EXCEPTION 'INVALID_SETTLEMENT'; END IF;
 SELECT * INTO o FROM eternyx_agent_supervised.objectives WHERE owner_id=p_owner AND id=p_objective FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'OBJECTIVE_DENIED'; END IF;
 -- A late settlement never revives a recovered, expired or settled claim.
 IF o.state<>'running' OR o.claim_id IS DISTINCT FROM p_claim_id THEN RETURN; END IF;
 IF p_outcome='completed' THEN
  IF p_result IS NULL OR jsonb_typeof(p_result)<>'object' THEN RAISE EXCEPTION 'INVALID_RESULT'; END IF;
  SELECT array_agg(t->>'id' ORDER BY ord) INTO ids
   FROM jsonb_array_elements(o.graph->'tasks') WITH ORDINALITY AS x(t,ord);
  IF (SELECT count(*) FROM jsonb_array_elements(p_result->'tasks'))<>array_length(ids,1) THEN RAISE EXCEPTION 'INVALID_RESULT'; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_result->'tasks') LOOP
   IF jsonb_typeof(item)<>'object' OR (SELECT count(*) FROM jsonb_object_keys(item))<>5 OR NOT (item ?& ARRAY['taskId','tool','inputHash','outputHash','output']) THEN RAISE EXCEPTION 'INVALID_RESULT'; END IF;
   SELECT value INTO task FROM jsonb_array_elements(o.graph->'tasks') WHERE value->>'id'=item->>'taskId';
   IF NOT FOUND OR task->>'tool' IS DISTINCT FROM item->>'tool' THEN RAISE EXCEPTION 'INVALID_RESULT'; END IF;
   IF item->'output' IS DISTINCT FROM eternyx_agent_supervised.expected_task_output(task) THEN RAISE EXCEPTION 'RESULT_VERIFICATION_FAILED'; END IF;
   IF item->>'inputHash' IS DISTINCT FROM eternyx_agent_supervised.digest(task->'input') THEN RAISE EXCEPTION 'RESULT_VERIFICATION_FAILED'; END IF;
   IF item->>'outputHash' IS DISTINCT FROM eternyx_agent_supervised.digest(item->'output') THEN RAISE EXCEPTION 'RESULT_VERIFICATION_FAILED'; END IF;
  END LOOP;
  UPDATE eternyx_agent_supervised.objectives SET state='completed',updated_at=ts,result=p_result,error=NULL,claim_id=NULL,lease_until=NULL WHERE id=p_objective;
 ELSIF p_outcome='cancelled' THEN
  UPDATE eternyx_agent_supervised.objectives SET state='cancelled',updated_at=ts,error='CANCELLED',claim_id=NULL,lease_until=NULL WHERE id=p_objective;
  UPDATE eternyx_agent_supervised.cancellations SET state='acknowledged',acknowledged_at=ts WHERE objective_id=p_objective AND state='requested';
 ELSIF p_outcome='interrupted' THEN
  UPDATE eternyx_agent_supervised.objectives SET state='interrupted',updated_at=ts,error='WORKER_CRASHED',claim_id=NULL,lease_until=NULL WHERE id=p_objective;
  UPDATE eternyx_agent_supervised.cancellations SET state='abandoned' WHERE objective_id=p_objective AND state='requested';
 ELSE
  UPDATE eternyx_agent_supervised.objectives SET state='failed',updated_at=ts,error='OBJECTIVE_WORKER_FAILED',claim_id=NULL,lease_until=NULL WHERE id=p_objective;
 END IF;
 -- The slot is released only here, in the terminal settlement.
 UPDATE eternyx_agent_supervised.slots SET objective_id=NULL,claim_id=NULL,claimed_at=NULL WHERE objective_id=p_objective;
END $$;

-- Request cancellation of a running objective. The request is durable before
-- any worker can observe it, and it is never acknowledged here.
CREATE FUNCTION eternyx_agent_supervised.request_cancellation(p_owner uuid,p_objective uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE o eternyx_agent_supervised.objectives%ROWTYPE; ts timestamptz:=clock_timestamp();
BEGIN
 SELECT * INTO o FROM eternyx_agent_supervised.objectives WHERE owner_id=p_owner AND id=p_objective FOR UPDATE;
 IF NOT FOUND OR o.state<>'running' THEN RAISE EXCEPTION 'OBJECTIVE_INACTIVE'; END IF;
 INSERT INTO eternyx_agent_supervised.cancellations(objective_id,owner_id,state,requested_at)
 VALUES(p_objective,p_owner,'requested',ts)
 ON CONFLICT(objective_id) DO UPDATE SET objective_id=excluded.objective_id;
END $$;

-- Reviewed resume of an interrupted objective. A fresh explicit approval is
-- required and the checkpoints decide which tasks still run. Nothing is
-- retried automatically.
CREATE FUNCTION eternyx_agent_supervised.resume_review(p_owner uuid,p_objective uuid,p_hash text,p_ttl_seconds integer)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE o eternyx_agent_supervised.objectives%ROWTYPE; ts timestamptz:=clock_timestamp();
BEGIN
 IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 300 THEN RAISE EXCEPTION 'INVALID_TTL'; END IF;
 SELECT * INTO o FROM eternyx_agent_supervised.objectives WHERE owner_id=p_owner AND id=p_objective FOR UPDATE;
 IF NOT FOUND OR o.state<>'interrupted' THEN RAISE EXCEPTION 'OBJECTIVE_INACTIVE'; END IF;
 IF p_hash IS DISTINCT FROM o.review_hash THEN RAISE EXCEPTION 'REVIEW_DENIED'; END IF;
 IF NOT EXISTS(SELECT 1 FROM eternyx_agent_supervised.task_checkpoints WHERE objective_id=p_objective) THEN RAISE EXCEPTION 'OBJECTIVE_NOT_RESUMABLE'; END IF;
 UPDATE eternyx_agent_supervised.objectives SET state='approved',updated_at=ts,error=NULL,expires_at=ts+make_interval(secs=>p_ttl_seconds) WHERE id=p_objective;
END $$;

-- Explicit operator reconciliation of lost claims. A claim whose lease has
-- expired is interrupted, never completed and never cancelled. Its slot is
-- released by the same transaction, because the claim is durably terminal.
CREATE FUNCTION eternyx_agent_supervised.recover_stale_claims(p_owner uuid)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE r record; ts timestamptz:=clock_timestamp(); n integer:=0;
BEGIN
 FOR r IN SELECT id FROM eternyx_agent_supervised.objectives
   WHERE owner_id=p_owner AND state='running' AND lease_until IS NOT NULL AND lease_until<=ts
   FOR UPDATE SKIP LOCKED LOOP
  UPDATE eternyx_agent_supervised.objectives SET state='interrupted',updated_at=ts,error='CLAIM_EXPIRED',claim_id=NULL,lease_until=NULL WHERE id=r.id;
  UPDATE eternyx_agent_supervised.cancellations SET state='abandoned' WHERE objective_id=r.id AND state='requested';
  UPDATE eternyx_agent_supervised.slots SET objective_id=NULL,claim_id=NULL,claimed_at=NULL WHERE objective_id=r.id;
  n:=n+1;
 END LOOP;
 RETURN n;
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_supervised FROM PUBLIC, anon, authenticated, service_role;
-- No policies, API grants, workers, credentials or exposed functions.
