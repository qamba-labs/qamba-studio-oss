-- COSTU-26 D6 (owner decision 2026-10-08): who the app offers Studio Cloud to.
--
-- Every model picker read "coming soon" for any non-admin, a beta gate written
-- before the wallet existed. The wallet now admits a member's Studio Cloud work
-- through trials, allowances and approved credit holds (proven 2026-10-08 with a
-- member trial image and plan on the pod), but the app could not start one, so
-- only an MCP client could. Customer Studio Cloud is still held, so the gate is
-- now a server-side MODE rather than the admin flag:
--   admins      — today's behaviour (the default this migration writes);
--   acceptance  — admins plus the listed account ids (the A1-style test member);
--   members     — every signed-in account.
-- It only decides what the app OFFERS. Pricing, approval, admission (an offline
-- pod refuses `studio_capacity_offline` before any charge) and the worker's
-- owner check still decide what runs. The ids live in executor_config, which has
-- RLS and no policies, so they are not readable by members.
--
-- Rollback: drop function studio_cloud_open(); delete from executor_config
-- where key='studio_cloud_ui'. The app then treats every non-admin as closed.
-- APPLIED 2026-10-08 07:29:00 UTC on the owner's instruction, default admins; the
-- mode was then set to acceptance listing the A1 member only (a data change, not
-- this file). Read back: that member true, another member false.
insert into executor_config(key,value) values('studio_cloud_ui','{"mode":"admins","accounts":[]}'::jsonb)
on conflict (key) do nothing;
create or replace function studio_cloud_open() returns boolean
language sql stable security definer set search_path=public as $$
  select auth.uid() is not null and (
    is_admin() or coalesce((
      select case c.value->>'mode'
        when 'members' then true
        when 'acceptance' then coalesce(c.value->'accounts','[]'::jsonb) ? auth.uid()::text
        else false end
      from executor_config c where c.key='studio_cloud_ui'), false));
$$;
revoke all on function studio_cloud_open() from public, anon;
grant execute on function studio_cloud_open() to authenticated, service_role;
