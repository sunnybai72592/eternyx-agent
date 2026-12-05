ALTER TABLE agent_stage_jobs ADD COLUMN combined_input TEXT
 CHECK(combined_input IS NULL OR (totals_input IS NULL AND text_input IS NULL AND length(combined_input)<=1024 AND json_valid(combined_input)));
