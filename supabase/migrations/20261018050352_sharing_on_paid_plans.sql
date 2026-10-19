-- Sharing on the paid plans, with seats (2026-10-11).
-- APPLIED 2026-10-18 05:03:52 UTC on the owner's instruction; Supabase recorded
-- it as 20261018050352 (written as 20261011130000). Read back: the A1 member
-- (Free) is refused viewer and editor shares; the owner reads studio, unlimited.
--
-- Until now `project_shares` checked one thing — that the caller owns the
-- project — and the dialog held sharing back from everyone but admins. The
-- owner has now put sharing on Pro and three seats on Max, the published
-- pricing says so, and the app's plan table (`src/lib/entitlement.ts`) grants
-- `team_sharing` to both. This is the enforcement behind that table: the
-- dialog is a courtesy, a row is what a share IS.
--
-- A SEAT IS AN EDITOR. A viewer reads and changes nothing, so it takes no seat
-- — which is the only reading under which one-seat Pro can share at all. The
-- owner holds one seat, so Pro may add viewers only and Max may make up to two
-- distinct accounts editors ACROSS every project it owns (a seat is a person,
-- not a project: the same editor on five projects is still one seat). Studio
-- (admins, through `entitlement_claims`) is unlimited.
--
-- NOTHING IS TAKEN AWAY. Shares that already exist stay exactly as they are;
-- the check runs on INSERT and on an UPDATE that makes someone an editor.
-- Revoking is untouched, and turning an editor INTO a viewer is always allowed
-- — never being able to reduce access is the worse failure.
--
-- `entitlement_claims()` is what decides the plan, for the same reason it does
-- everywhere else: it applies `plan_until` and maps an admin to studio, so an
-- expired beta Pro is Free here at exactly the moment it is Free in the app.

create or replace function public.share_allowed(p_project uuid, p_user uuid, p_role text)
returns boolean
language plpgsql stable security definer set search_path = public
as $$
declare
  v_plan text;
  v_limit int;
  v_used int;
begin
  if auth.uid() is null then return false; end if;
  if not exists (select 1 from projects p where p.id = p_project and p.owner_id = auth.uid()) then
    return false;
  end if;
  select c.plan into v_plan from public.entitlement_claims() c;
  if coalesce(v_plan, 'free') not in ('pro', 'max', 'studio') then return false; end if;
  if p_role = 'viewer' then return true; end if;
  if p_role <> 'editor' then return false; end if;

  v_limit := case v_plan
    when 'pro' then 0
    when 'max' then 2
    when 'studio' then null
  end;
  if v_limit is null then return true; end if;

  -- Already an editor on another of this owner's projects: no new seat.
  if exists (select 1 from project_shares s join projects p on p.id = s.project_id
             where p.owner_id = auth.uid() and s.user_id = p_user and s.role = 'editor') then
    return true;
  end if;

  select count(distinct s.user_id) into v_used
    from project_shares s join projects p on p.id = s.project_id
   where p.owner_id = auth.uid() and s.role = 'editor' and s.user_id <> p_user;
  return v_used < v_limit;
end
$$;

revoke all on function public.share_allowed(uuid, uuid, text) from public, anon;
grant execute on function public.share_allowed(uuid, uuid, text) to authenticated;

drop policy if exists project_shares_insert on project_shares;
create policy project_shares_insert on project_shares for insert to authenticated
  with check (public.share_allowed(project_id, user_id, role));

drop policy if exists project_shares_update on project_shares;
create policy project_shares_update on project_shares for update to authenticated
  using (exists (select 1 from projects p
                  where p.id = project_id and p.owner_id = auth.uid()))
  with check (
    exists (select 1 from projects p where p.id = project_id and p.owner_id = auth.uid())
    and (role = 'viewer' or public.share_allowed(project_id, user_id, role))
  );

-- What the dialog shows: this owner's plan, seats and editors in use, in one
-- call. Same arithmetic as `share_allowed`, so the screen cannot promise a
-- share the insert would then refuse.
create or replace function public.share_seats()
returns table (plan text, editor_limit int, editors_used int)
language sql stable security definer set search_path = public
as $$
  select c.plan,
         case c.plan when 'pro' then 0 when 'max' then 2 when 'studio' then null else 0 end,
         (select count(distinct s.user_id)::int
            from project_shares s join projects p on p.id = s.project_id
           where p.owner_id = auth.uid() and s.role = 'editor')
    from public.entitlement_claims() c
$$;

revoke all on function public.share_seats() from public, anon;
grant execute on function public.share_seats() to authenticated;
