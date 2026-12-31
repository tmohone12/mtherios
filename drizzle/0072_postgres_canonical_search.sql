-- Canonical record search now lives in PostgreSQL. The searchable text is a
-- derived projection of canon; the embedding is optional (pgvector) and the
-- full-text vector is the fallback when embeddings are unavailable.
ALTER TABLE search_index_records
    ADD COLUMN IF NOT EXISTS title text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS content text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS entity_type text,
    ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'player_known',
    ADD COLUMN IF NOT EXISTS embedding vector;

-- Generated and intentionally absent from the Drizzle/export schema, like the
-- memory and transcript search vectors.
ALTER TABLE search_index_records
    ADD COLUMN IF NOT EXISTS search_vector tsvector
    GENERATED ALWAYS AS (
        setweight(to_tsvector('english'::regconfig, coalesce(title, '')), 'A')
        || to_tsvector('english'::regconfig, coalesce(content, ''))
    ) STORED;

CREATE INDEX IF NOT EXISTS search_index_records_search_vector_idx
    ON search_index_records USING gin (search_vector);

CREATE INDEX IF NOT EXISTS search_index_records_story_scope_idx
    ON search_index_records (story_id, record_type, entity_type, status);
