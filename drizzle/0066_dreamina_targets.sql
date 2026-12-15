-- A picture belongs to one saved passage or one versioned character / place.
ALTER TABLE dreamina_scenes ALTER COLUMN entry_id DROP NOT NULL;
ALTER TABLE dreamina_scenes ADD COLUMN entity_id text REFERENCES entities(id) ON DELETE CASCADE;
ALTER TABLE dreamina_scenes ADD COLUMN target_kind text NOT NULL DEFAULT 'scene';
ALTER TABLE dreamina_scenes ADD COLUMN target_version integer;
ALTER TABLE dreamina_scenes ADD CONSTRAINT dreamina_target CHECK (
    (target_kind='scene' AND entry_id IS NOT NULL AND entity_id IS NULL AND target_version IS NULL) OR
    (target_kind IN ('portrait','location') AND entry_id IS NULL AND entity_id IS NOT NULL AND target_version IS NOT NULL)
);
CREATE INDEX dreamina_target_idx ON dreamina_scenes (story_id, entity_id, created_at DESC) WHERE entity_id IS NOT NULL;
