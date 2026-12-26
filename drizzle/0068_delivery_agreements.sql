-- Author-only agreements. Legacy agreements are prose exposed to generic readers and writers.
create table delivery_agreements (
    story_id text not null references stories(id) on delete cascade,
    id text not null,
    payload jsonb not null,
    primary key (story_id, id)
);

-- Rewrite must rewind receipts and both lots together (0059).
create trigger turn_undo_capture after insert or update or delete on delivery_agreements
    for each row execute function mythengine_turn_undo_capture('story_id', 'story_id', 'id');
