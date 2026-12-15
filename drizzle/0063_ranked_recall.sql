-- Querying a common word can match most of a campaign. Compute the same
-- title-weighted document once per write, not once per hit per search.
-- The vector is derived data, intentionally absent from the export schema.
ALTER TABLE memory_nodes
    ADD COLUMN IF NOT EXISTS memory_search_vector tsvector
    GENERATED ALWAYS AS (
        setweight(to_tsvector('english'::regconfig, coalesce(title, '')), 'A')
        || to_tsvector('english'::regconfig, coalesce(content, '') || ' ' || coalesce(summary, ''))
    ) STORED;

-- Primary names use the same normalization as entity_aliases.normalized_alias.
CREATE INDEX IF NOT EXISTS entities_story_lookup_name_idx ON entities
    (story_id, trim(regexp_replace(lower(name), '[^a-z0-9]+', ' ', 'g')));

-- Only rows that actually carry corrections participate in the dependency check.
CREATE INDEX IF NOT EXISTS memory_nodes_story_revision_idx ON memory_nodes (story_id, updated_at DESC, id)
    WHERE metadata ?| ARRAY[
        'supersedesId', 'supersedesIds', 'supersedesMemoryNodeIds', 'supersedesMemoryNodeId',
        'supersedesEventIds', 'supersedesEventId', 'supersedesEntryIds', 'supersedesEntryId',
        'supersedesPatchIds', 'supersedesPatchId', 'replacesId', 'replacesIds', 'invalidatesIds',
        'correctionKey', 'supersessionKey', 'deadlineKey', 'temporalKey'
    ]::text[];
