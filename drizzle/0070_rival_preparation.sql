-- Private, disposable author selection. Never part of a portable story or editable record.
-- Replacing the story/entities (including a checkpoint restore) retires the selection.
create table rival_preparation (
 story_id text primary key references stories(id) on delete cascade,
 entity_id text not null references entities(id) on delete cascade,
 away_id text not null references entities(id) on delete cascade,
 generation uuid not null default gen_random_uuid()
);
-- Deliberately not projected in the public Drizzle clock schema. Undo already captures the whole row.
alter table world_time_changes add column rival_generation uuid, add column rival_source bytea;
-- Bind the exchange, not just reusable entry IDs. Public projections never read either column.
create function rival_source_key(n story_entries, p story_entries) returns bytea language sql immutable strict as $$
 select sha256(convert_to(jsonb_build_array(n.id,n.content,n.position,p.id,p.content,p.position)::text,'UTF8'))
$$;
create index rival_changes on world_time_changes(story_id, rival_generation, clock_revision desc)
 where rival_generation is not null;

-- All writers, including generic record replacement and undo. Comparing only at clock ticks
-- would accidentally give a recreated A the credit from A -> B -> A.
create function invalidate_rival_plan() returns trigger language plpgsql as $$
begin
 delete from rival_preparation where story_id=old.story_id and entity_id=old.id;
 return new;
end $$;
create trigger invalidate_rival_plan after update on entities for each row
when (old.type = 'character' and (
 old.name is distinct from new.name or old.type is distinct from new.type or old.story_id is distinct from new.story_id or
 coalesce(old.state->'currentGoal',old.metadata->'currentGoal') is distinct from coalesce(new.state->'currentGoal',new.metadata->'currentGoal') or
 coalesce(old.state->'currentPlan',old.metadata->'currentPlan') is distinct from coalesce(new.state->'currentPlan',new.metadata->'currentPlan') or
 coalesce(old.state->'lastIndependentAction',old.metadata->'lastIndependentAction') is distinct from coalesce(new.state->'lastIndependentAction',new.metadata->'lastIndependentAction')))
execute function invalidate_rival_plan();
