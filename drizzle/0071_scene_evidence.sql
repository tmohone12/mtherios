-- Author-approved annotations only. Never store the derived graph as canon.
CREATE TABLE scene_libraries (
    story_id text NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
    revision integer NOT NULL CHECK (revision > 0),
    content_hash text NOT NULL,
    xml_source text NOT NULL,
    bindings jsonb NOT NULL,
    links jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (story_id, revision)
);
create trigger turn_undo_capture after insert or update or delete on scene_libraries
    for each row execute function mythengine_turn_undo_capture('story_id', 'story_id', 'revision');

-- Only the selected prior values survive a restart. A rewritten entry retires
-- its packet and operation claims with the same transaction as the entry.
CREATE TABLE scene_turn_packets (
    story_id text NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
    entry_id text NOT NULL REFERENCES story_entries(id) ON DELETE CASCADE,
    player_id text NOT NULL REFERENCES story_entries(id) ON DELETE CASCADE,
    source_position integer NOT NULL CHECK (source_position >= 0),
    prior_revision integer NOT NULL CHECK (prior_revision >= 0),
    source_hash text NOT NULL,
    prior_values jsonb NOT NULL,
    selection jsonb NOT NULL,
    primary_applied boolean NOT NULL DEFAULT false,
    state_applied boolean NOT NULL DEFAULT false,
    PRIMARY KEY (story_id, entry_id)
);
