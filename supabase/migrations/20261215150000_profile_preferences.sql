-- User-level UI and email notification preferences stored on profiles.
-- Existing RLS (`profiles_update` for id = auth.uid() or is_admin()) and
-- `neon_guard_profile_role` trigger already permit self-updates to non-role/non-plan columns.
alter table public.profiles
  add column if not exists preferences jsonb not null default '{}'::jsonb;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'profiles_preferences_is_object'
      and conrelid = 'public.profiles'::regclass
  ) then
    alter table public.profiles
      add constraint profiles_preferences_is_object
      check (jsonb_typeof(preferences) = 'object');
  end if;
end $$;
