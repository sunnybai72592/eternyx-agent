-- Manual rollback for 20260106001300_hosted_failure_trace.sql. The schema is private to the Agent, so dropping it
-- removes every object this migration created. Review before running against a
-- hosted project: this is irreversible for the data inside the schema.
DROP SCHEMA IF EXISTS eternyx_agent_trace CASCADE;
