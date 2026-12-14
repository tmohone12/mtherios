-- Current hierarchy is a projection. Directed, dated part-of rows remain the
-- authority for historical reads, imports, undo, and provenance.
alter table stories add column current_location_spot text;
create table location_nodes (
  location_id text primary key references entities(id) on delete cascade,
  story_id text not null references stories(id) on delete cascade,
  parent_location_id text references location_nodes(location_id) deferrable initially deferred,
  ancestor_ids text[] not null,
  local_name text not null,
  normalized_name text generated always as (lower(regexp_replace(btrim(local_name), '[[:space:]]+', ' ', 'g'))) stored,
  display_path text not null,
  kind text not null check (kind in ('region','city','district','site','building','room','wilderness','other')),
  scale_rank smallint not null check (scale_rank between 0 and 5),
  persistence text not null check (persistence in ('canonical','ephemeral')),
  atlas_place_id text,
  check (not location_id = any(ancestor_ids))
);
create index location_nodes_ancestors on location_nodes using gin(ancestor_ids);
-- Closing a dated edge before inserting its successor briefly makes the child
-- a root. Validate the final graph, treating all null parents as one scope.
alter table location_nodes add constraint location_nodes_scoped_name
  unique nulls not distinct (story_id, parent_location_id, normalized_name) deferrable initially deferred;

-- Recompute a single story when its topology changes, not on ordinary scene
-- presence changes. A cycle/ambiguous link never grants inherited context.
create function refresh_location_nodes(sid text) returns void language plpgsql as $$
begin
  perform 1 from stories where id=sid for update;
  if not found then return; end if;
  delete from location_nodes where story_id=sid;
  insert into location_nodes(location_id,story_id,parent_location_id,ancestor_ids,local_name,display_path,kind,scale_rank,persistence,atlas_place_id)
  with recursive places as (
    select e.id,e.name,e.state,e.metadata,
      case when state->>'locationKind' in ('region','city','district','site','building','room','wilderness')
        then state->>'locationKind' else 'other' end as kind
    from entities e where story_id=sid and type='location'
  ), parents as (
    select r.source_entity_id as child, min(r.target_entity_id) as parent
    from relationships r join stories s on s.id=r.story_id
    where r.story_id=sid and r.type='part-of' and not r.bidirectional
      and coalesce(r.metadata->>'status','active')='active' and r.metadata->>'nonCanon' is distinct from 'true'
      and (r.metadata->>'validFromTurn' is null or (r.metadata->'validFromTurn') <= to_jsonb(s.current_turn))
      and (r.metadata->>'validToTurn' is null or (r.metadata->'validToTurn') > to_jsonb(s.current_turn))
    group by r.source_entity_id having count(*)=1 and bool_and(r.metadata->>'visibility' is distinct from 'secret')
  ), nodes as (
    select p.*,a.id as parent,
      case when a.id is null then p.name else split_part(regexp_replace(p.name,'^.*[[:space:]][–—-][[:space:]]+',''),' atop ',1) end as local
    from places p left join parents on child=p.id left join places a on a.id=parents.parent
  ), tree(id,ancestors,path) as (
    select id,array[]::text[],local from nodes where parent is null
    union all
    select n.id,t.ancestors||t.id,t.path||' > '||n.local from tree t join nodes n on n.parent=t.id
  )
  select n.id,sid,case when t.id is not null then n.parent end,coalesce(t.ancestors,'{}'),
    case when t.id is null then n.name else n.local end,coalesce(t.path,n.name),n.kind,
    case n.kind when 'region' then 0 when 'city' then 1 when 'district' then 2 when 'building' then 4 when 'room' then 5 else 3 end,
    case when n.state->>'persistence'='ephemeral' then 'ephemeral' else 'canonical' end,n.metadata->>'atlasPlaceId'
  from nodes n left join tree t on t.id=n.id;
end $$;

create function sync_location_nodes() returns trigger language plpgsql as $$
declare sid text;
begin
  if tg_table_name='stories' then
    sid:=new.id;
    if old.current_turn=new.current_turn or not exists (
      select 1 from relationships r cross join lateral (values (r.metadata->'validFromTurn'), (r.metadata->'validToTurn')) b(boundary)
      where story_id=sid and type='part-of' and b.boundary > to_jsonb(least(old.current_turn,new.current_turn))
        and b.boundary <= to_jsonb(greatest(old.current_turn,new.current_turn))
    ) then return null; end if;
  else
    sid:=case when tg_op='DELETE' then old.story_id else new.story_id end;
    -- Snapshot imports project this story once, after its edges are restored.
    if tg_op='INSERT' and sid=current_setting('mythengine.import_location_story', true) then return null; end if;
    if tg_table_name='entities' then
      if old.type is distinct from 'location' and new.type is distinct from 'location' then return null; end if;
      if tg_op='UPDATE' and (old.name,old.type,old.story_id,old.state->>'locationKind',old.state->>'persistence',old.metadata->>'atlasPlaceId') is not distinct from
        (new.name,new.type,new.story_id,new.state->>'locationKind',new.state->>'persistence',new.metadata->>'atlasPlaceId') then return null; end if;
    elsif old.type is distinct from 'part-of' and new.type is distinct from 'part-of' then return null;
    end if;
    if tg_op='UPDATE' and old.story_id<>new.story_id then perform refresh_location_nodes(old.story_id); end if;
  end if;
  perform refresh_location_nodes(sid);
  return null;
end $$;
create trigger location_entity_sync after insert or update or delete on entities for each row execute function sync_location_nodes();
create trigger location_edge_sync after insert or update or delete on relationships for each row execute function sync_location_nodes();
create trigger location_turn_sync after update of current_turn on stories for each row execute function sync_location_nodes();
select refresh_location_nodes(id) from stories;

-- Return evidence, not resolved lore. Authorization, expiry, exceptions and
-- inheritance are evaluated by the same resolver as historical previews.
create function location_lore_rows(sid text, lid text, turn_no integer)
returns table(places jsonb, edges jsonb, claims jsonb) language sql stable as $$
  with path as (
    select n.ancestor_ids || n.location_id as ids
    from location_nodes n join stories s on s.id=n.story_id
    where n.story_id=sid and n.location_id=lid and s.current_turn=turn_no
      and cardinality(n.ancestor_ids)<=8
  )
  select
    (select jsonb_agg(p) from (select id,story_id as "storyId",type,name,description,status,visibility,state,metadata,
       source_entry_ids as "sourceEntryIds" from entities where story_id=sid and id=any(path.ids)) p),
    (select jsonb_agg(r) from (select id,story_id as "storyId",source_entity_id as "sourceEntityId",target_entity_id as "targetEntityId",
       type,bidirectional,metadata from relationships where story_id=sid and type='part-of' and source_entity_id=any(path.ids) limit 101) r),
    (select jsonb_agg(f) from (select id,story_id as "storyId",subject_entity_id as "subjectEntityId",type,title,statement,status,visibility,metadata,
       source_entry_ids as "sourceEntryIds",source_event_ids as "sourceEventIds",source_patch_ids as "sourcePatchIds"
       from facts where story_id=sid and subject_entity_id=any(path.ids) and visibility in ('public','player_known') order by id limit 401) f)
  from path;
$$;
