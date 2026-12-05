ALTER TABLE agent_stage_jobs ADD COLUMN text_input TEXT
 CHECK(text_input IS NULL OR (totals_input IS NULL AND length(text_input)<=1024 AND json_valid(text_input)));
