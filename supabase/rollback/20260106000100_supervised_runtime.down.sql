-- Manual rollback for 20260106000100_supervised_runtime.sql. The schema is private to the Agent, so dropping it
-- removes every object this migration created. Review before running against a
-- hosted project: this is irreversible for the data inside the schema.
DROP SCHEMA IF EXISTS eternyx_agent_supervised CASCADE;
