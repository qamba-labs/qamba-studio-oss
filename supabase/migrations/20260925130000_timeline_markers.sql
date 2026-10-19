-- MARKERS ON A CUT: a named point in timeline time.
--
-- The editor had no way to mark a moment — "the line lands here", "music hit",
-- "fix the grade from here" — so every note about the cut lived somewhere that
-- does not move with it. A marker is a row rather than an entry in a jsonb
-- array on `timelines` for three reasons: it is live (realtime delivers a
-- marker another tab adds, without re-reading the whole timeline row), it can
-- carry a review note of any length without bloating the row every editor
-- write rewrites, and it has an author.
--
-- `t_ms` is timeline time, the clock the ruler shows. Markers are not
-- render-affecting and nothing on the worker reads them.
--
-- The editor treats this table as optional: it reads markers separately from
-- the timeline and binds the realtime channel to this table only after a read
-- has SUCCEEDED, because binding a table the publication does not carry kills
-- realtime for the whole app (src/hooks/realtimeTables.ts). A frontend that
-- ships before this migration therefore degrades to "no markers" and nothing
-- else.
--
-- Unqualified, like every table in this directory: `scripts/sqlSchema.mjs`
-- matches bare names, and the local plane's schema is generated from it.
create table if not exists timeline_markers (
  id uuid primary key default gen_random_uuid(),
  timeline_id uuid not null references timelines(id) on delete cascade,
  t_ms integer not null default 0 check (t_ms >= 0),
  label text not null default '',
  color text not null default 'amber',
  note text,
  -- Who placed it, written by the client from its session. Not a column
  -- default: the local plane has no auth.uid(), and its schema is generated
  -- from these defaults.
  created_by uuid,
  owner_id uuid,
  project_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists timeline_markers_timeline_idx on timeline_markers (timeline_id, t_ms);
create index if not exists timeline_markers_project_scope_idx on timeline_markers (project_id);
create index if not exists timeline_markers_owner_idx on timeline_markers (owner_id);

drop trigger if exists timeline_markers_updated on timeline_markers;
create trigger timeline_markers_updated before update on timeline_markers
  for each row execute procedure extensions.moddatetime(updated_at);

-- The ownership machinery, applied to exactly this table. `neon_owned_tables()`
-- and the parent map in 20260812190000_accounts.sql name it too — that file is
-- the source `src/lib/ownership.test.ts` reads, so a table added in only one of
-- the two places fails the guard test rather than shipping with `using (true)`.
create or replace function public.neon_owned_tables()
returns text[]
language sql
immutable
as $$
  select array[
    -- v2
    'projects', 'episodes', 'assets', 'jobs', 'cost_ledger',
    'collections', 'collection_assets',
    'chat_threads', 'chat_messages',
    'bible_entries', 'bible_revisions', 'bible_assets',
    'storyboards', 'scenes', 'beats',
    'generation_blocks', 'block_takes', 'take_reviews', 'take_assemblies',
    'timelines', 'tracks', 'clips', 'timeline_markers',
    'rag_documents', 'rag_chunks',
    'custom_workflows', 'voice_clones',
    'film_shares', 'product_events',
    -- v1 (the legacy studio still holds the catch-all route)
    'series', 'shots', 'takes', 'references_', 'voices'
  ];
$$;

-- The owner and the project scope come from the parent timeline, like every
-- row below a project: a marker a collaborator adds belongs to the project's
-- owner, and one inserted under someone else's timeline is refused by the
-- insert policy's WITH CHECK.
drop trigger if exists timeline_markers_set_owner on timeline_markers;
create trigger timeline_markers_set_owner before insert on timeline_markers
  for each row execute function public.set_row_owner('timelines', 'timeline_id');

alter table timeline_markers enable row level security;

drop policy if exists timeline_markers_select on timeline_markers;
create policy timeline_markers_select on timeline_markers for select to authenticated
  using (owner_id = auth.uid() or project_id in (select public.shared_projects('viewer')));
drop policy if exists timeline_markers_insert on timeline_markers;
create policy timeline_markers_insert on timeline_markers for insert to authenticated
  with check (owner_id = auth.uid() or project_id in (select public.shared_projects('editor')));
drop policy if exists timeline_markers_update on timeline_markers;
create policy timeline_markers_update on timeline_markers for update to authenticated
  using (owner_id = auth.uid() or project_id in (select public.shared_projects('editor')));
drop policy if exists timeline_markers_delete on timeline_markers;
create policy timeline_markers_delete on timeline_markers for delete to authenticated
  using (owner_id = auth.uid() or project_id in (select public.shared_projects('editor')));

-- A DELETE puts only the replica identity in the WAL, so `owner_id = auth.uid()`
-- cannot be evaluated and realtime drops the event for everyone — "I removed
-- the marker and the other tab still shows it".
alter table timeline_markers replica identity full;

do $do$
begin
  if not exists (
    select 1 from pg_publication_tables
     where pubname = 'supabase_realtime' and schemaname = 'public'
       and tablename = 'timeline_markers') then
    alter publication supabase_realtime add table timeline_markers;
  end if;
end
$do$;
