-- Look up edges from the current cast without scanning the full memory store.
CREATE INDEX IF NOT EXISTS memory_nodes_entity_links_idx ON memory_nodes USING gin (entity_ids);
CREATE INDEX IF NOT EXISTS memory_nodes_actor_claims_idx ON memory_nodes USING gin ((metadata->'actorClaims') jsonb_path_ops)
    WHERE metadata ? 'actorClaims';
