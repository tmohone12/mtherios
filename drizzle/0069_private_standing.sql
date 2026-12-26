-- Not editable world records. Snapshots are separate from public checkpoint payloads.
CREATE TABLE standing_history (
 story_id text PRIMARY KEY REFERENCES stories(id) ON DELETE CASCADE,
 revision uuid NOT NULL DEFAULT gen_random_uuid(),
 acts jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE TABLE standing_checkpoints (
 checkpoint_id text PRIMARY KEY REFERENCES context_checkpoints(id) ON DELETE CASCADE,
 story_id text NOT NULL REFERENCES standing_history(story_id) ON DELETE CASCADE,
 acts jsonb NOT NULL
);
-- Source edits/deletes, including rewrite and sync, permanently retire their grants.
CREATE FUNCTION retire_standing_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE standing_history SET revision=gen_random_uuid(), acts=coalesce((
  SELECT jsonb_agg(a ORDER BY ord) FROM jsonb_array_elements(acts) WITH ORDINALITY t(a,ord)
  WHERE a->>'entryId' <> OLD.id AND a->>'parentId' <> OLD.id
    AND a->>'agentId' <> OLD.id AND a->>'targetId' <> OLD.id AND a->>'placeId' <> OLD.id
 ), '[]'::jsonb) WHERE story_id=OLD.story_id AND EXISTS (
  SELECT 1 FROM jsonb_array_elements(acts) a WHERE OLD.id IN (a->>'entryId', a->>'parentId', a->>'agentId', a->>'targetId', a->>'placeId')
 );
 RETURN OLD;
END $$;
CREATE TRIGGER retire_standing_role AFTER DELETE ON entities FOR EACH ROW EXECUTE FUNCTION retire_standing_source();
CREATE TRIGGER retire_standing_delete AFTER DELETE ON story_entries FOR EACH ROW EXECUTE FUNCTION retire_standing_source();
CREATE TRIGGER retire_standing_edit AFTER UPDATE ON story_entries FOR EACH ROW WHEN (
 (OLD.content, OLD.type, OLD.parent_id, OLD.branch_id, OLD.position, OLD.story_id) IS DISTINCT FROM
 (NEW.content, NEW.type, NEW.parent_id, NEW.branch_id, NEW.position, NEW.story_id)
) EXECUTE FUNCTION retire_standing_source();
