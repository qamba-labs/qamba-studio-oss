-- What the HOSTED Qamba MCP remembers between calls (mcp.qambastudio.com).
--
-- The stdio MCP keeps quotes, duplicate-submit records and its spend ledger in
-- one JSON file per machine (~/.qamba/mcp-state.json). A hosted server answers
-- each request on whichever instance is warm, so the same three things live
-- here instead: one row per record, keyed by the signed-in USER, written with
-- that user's own token (the server never holds the service key).
--
-- Rows, not one blob per user: two tool calls from one connection can run at
-- once, and each writes only the records it touched, so neither can overwrite
-- what the other did.
--
-- Like the file, this is a cache of decisions and not the truth about work:
-- a duplicate submit is also refused against jobs.payload.mcp_idempotency_key,
-- and credits are enforced by the wallet. Losing a row costs a stale quote or
-- an undercounted spend cap, never a duplicate render or an unpaid one.
create table mcp_records (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  kind text not null check (kind in ('quote', 'idem', 'spend')),
  key text not null check (length(key) between 1 and 300),
  value jsonb not null,
  at timestamptz not null default now(),
  primary key (user_id, kind, key)
);

alter table mcp_records enable row level security;

create policy mcp_records_select on mcp_records for select to authenticated
  using (user_id = auth.uid());
create policy mcp_records_insert on mcp_records for insert to authenticated
  with check (user_id = auth.uid());
create policy mcp_records_update on mcp_records for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy mcp_records_delete on mcp_records for delete to authenticated
  using (user_id = auth.uid());

revoke all on mcp_records from anon;
grant select, insert, update, delete on mcp_records to authenticated;
