ALTER TABLE agent_stage_jobs ADD COLUMN checkpoint TEXT
 CHECK(checkpoint IS NULL OR (state IN ('running','interrupted') AND length(checkpoint)<=16384 AND json_valid(checkpoint)));
