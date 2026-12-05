ALTER TABLE agent_stage_jobs ADD COLUMN composed_input TEXT
 CHECK(composed_input IS NULL OR (totals_input IS NULL AND text_input IS NULL AND combined_input IS NULL AND length(composed_input)<=1024 AND json_valid(composed_input)));
