-- Use the stored weighted document for both filtering and ranking. The earlier
-- expression index in 0001 also supports older runtimes during a rolling restart.
CREATE INDEX IF NOT EXISTS memory_nodes_ranked_search_idx ON memory_nodes USING gin (memory_search_vector);
CREATE INDEX IF NOT EXISTS story_events_actor_claims_idx ON story_events USING gin ((metadata->'actorClaims') jsonb_path_ops)
    WHERE metadata ? 'actorClaims';
CREATE INDEX IF NOT EXISTS entity_aliases_story_entity_idx ON entity_aliases (story_id, entity_id);
CREATE INDEX IF NOT EXISTS npc_beliefs_recent_actor_idx ON npc_beliefs (story_id, believer_entity_id, updated_at DESC, id);
