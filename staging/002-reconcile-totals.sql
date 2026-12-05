ALTER TABLE agent_stage_jobs ADD COLUMN totals_input TEXT
 CHECK(totals_input IS NULL OR (length(totals_input) <= 320 AND json_valid(totals_input)));
