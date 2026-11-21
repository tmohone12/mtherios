-- Turn undo log: what changed in a story's records since its latest turn was saved, so that
-- turn can be taken back and written again ("Rewrite" on the latest reply).
--
-- Saving a turn opens a scope for its story (turn_undo_scopes, one row per story, named by the
-- narration entry). While that scope is open, a row trigger on the story's record tables notes
-- every insert, update and delete of that story's rows in turn_undo_log, whichever transaction or
-- job makes it: an insert as its key, an update as the old values of the columns that changed, a
-- delete as the whole old row. Rows first created inside the scope are not logged again (undo
-- just removes them), version-only updates are skipped, and logging stops after 24 hours or
-- 20,000 log rows (the scope is then marked overflowed and that turn can no longer be rewritten).
-- The next turn replaces the scope and its log. Nothing reads the log except turn.rewrite.
--
-- A transaction that sets mythengine.turn_undo_off to 'on' (set_config, local) is not logged; the
-- undo itself runs that way.
--
-- Additive. Rollback:
--   drop trigger turn_undo_capture on <each table below>;
--   drop function mythengine_turn_undo_capture(); drop table turn_undo_log; drop table turn_undo_scopes;

create table turn_undo_scopes (
	story_id text primary key references stories(id) on delete cascade,
	scope text not null,
	opened_at timestamptz not null default now(),
	log_start_id bigint not null default 0,
	overflowed boolean not null default false
);

create table turn_undo_log (
	id bigserial primary key,
	story_id text not null references stories(id) on delete cascade,
	scope text not null,
	table_name text not null,
	row_key jsonb not null,
	op text not null check (op in ('I','U','D')),
	old_row jsonb,
	created_at timestamptz not null default now()
);

create index turn_undo_log_row_idx on turn_undo_log (story_id, scope, table_name, row_key);

-- Arguments: the column holding the story id, then the primary key column(s).
create function mythengine_turn_undo_capture() returns trigger language plpgsql as $$
declare
	v_row jsonb;
	v_new jsonb;
	v_story text;
	v_scope text;
	v_start bigint;
	v_key jsonb := '{}'::jsonb;
	v_old jsonb;
	v_id bigint;
	i int;
begin
	if current_setting('mythengine.turn_undo_off', true) = 'on' then return null; end if;
	if tg_op = 'INSERT' then v_row := to_jsonb(new); else v_row := to_jsonb(old); end if;
	v_story := v_row ->> tg_argv[0];
	if v_story is null then return null; end if;
	select scope, log_start_id into v_scope, v_start from turn_undo_scopes
		where story_id = v_story and not overflowed and opened_at > now() - interval '24 hours';
	if not found then return null; end if;
	for i in 1 .. tg_nargs - 1 loop
		v_key := v_key || jsonb_build_object(tg_argv[i], v_row -> tg_argv[i]);
	end loop;
	if tg_op = 'INSERT' then
		insert into turn_undo_log (story_id, scope, table_name, row_key, op)
			values (v_story, v_scope, tg_table_name, v_key, 'I') returning id into v_id;
	else
		-- A row created inside this scope is removed whole by an undo; its later changes are not needed.
		if exists (select 1 from turn_undo_log where story_id = v_story and scope = v_scope
			and table_name = tg_table_name and row_key = v_key and op = 'I') then return null; end if;
		if tg_op = 'UPDATE' then
			v_new := to_jsonb(new);
			select jsonb_object_agg(o.key, o.value) into v_old from jsonb_each(v_row) o
				where (v_new -> o.key) is distinct from o.value and o.key not in ('server_version', 'updated_at');
			if v_old is null then return null; end if;
			insert into turn_undo_log (story_id, scope, table_name, row_key, op, old_row)
				values (v_story, v_scope, tg_table_name, v_key, 'U', v_old) returning id into v_id;
		else
			insert into turn_undo_log (story_id, scope, table_name, row_key, op, old_row)
				values (v_story, v_scope, tg_table_name, v_key, 'D', v_row) returning id into v_id;
		end if;
	end if;
	if v_id - v_start > 20000 then
		update turn_undo_scopes set overflowed = true where story_id = v_story and scope = v_scope;
	end if;
	return null;
end $$;

create trigger turn_undo_capture after update on stories
	for each row execute function mythengine_turn_undo_capture('id', 'id');
create trigger turn_undo_capture after insert or update or delete on story_entries
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on entities
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on entity_aliases
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on relationships
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on factions
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on faction_memberships
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on faction_resources
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on faction_goals
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on faction_projects
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on npc_beliefs
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on agreements
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on story_threads
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on story_events
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on npc_event_links
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on state_patches
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on facts
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on source_refs
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on patch_proposals
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on continuity_warnings
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on memory_nodes
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on world_clocks
	for each row execute function mythengine_turn_undo_capture('story_id', 'story_id', 'branch');
create trigger turn_undo_capture after insert or update or delete on world_time_changes
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
create trigger turn_undo_capture after insert or update or delete on gameplay_effects
	for each row execute function mythengine_turn_undo_capture('story_id', 'id');
