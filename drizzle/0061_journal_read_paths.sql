-- Match the actual page order in world.records and the two hot memory windows.
CREATE INDEX IF NOT EXISTS entities_story_type_page_idx
    ON entities (story_id, type, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS entities_story_page_idx
    ON entities (story_id, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS memory_nodes_story_page_idx
    ON memory_nodes (story_id, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS memory_nodes_story_priority_idx
    ON memory_nodes (story_id, importance DESC, updated_at DESC, id);

-- The recall predicate ORs FTS and a substring match on both title and content.
-- 0001 supplies the title trigram index and the unweighted document GIN.
CREATE INDEX IF NOT EXISTS memory_nodes_content_trgm_idx
    ON memory_nodes USING gin (content gin_trgm_ops);
