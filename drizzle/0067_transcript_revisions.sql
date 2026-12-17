-- Resolve corrections independently of the words in the current search.
-- Keep ordinary turns, including their provider audit data, out of this index.
CREATE INDEX IF NOT EXISTS story_entries_story_revision_idx ON story_entries (story_id, position DESC, id)
    WHERE metadata ?| ARRAY[
        'supersedesId', 'supersedesIds', 'supersedesMemoryNodeIds', 'supersedesMemoryNodeId',
        'supersedesEventIds', 'supersedesEventId', 'supersedesEntryIds', 'supersedesEntryId',
        'supersedesPatchIds', 'supersedesPatchId', 'replacesId', 'replacesIds', 'invalidatesIds',
        'correctionKey', 'supersessionKey', 'deadlineKey', 'temporalKey'
    ]::text[];
