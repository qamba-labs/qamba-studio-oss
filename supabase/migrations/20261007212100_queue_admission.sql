-- COSTU-27 — capacity-aware queue admission for members.
--
-- The 2026-10-04 load test failed the queue target (P95 1,080.7 s for a
-- 17-job burst on one GPU), and production GPU jobs are far larger than that
-- fixture (master_pass P50 378 s, P95 1,233 s warm). A static count cap cannot
-- bound a wait whose unit of work varies tenfold, and with the studio pod
-- stopped a member's GPU job is not slow, it is unbounded.
--
-- So a member's job on an admission lane is admitted only when (a) something
-- is live to run it and (b) the estimated wait — the work already ahead of it,
-- in measured seconds, divided by live capacity — is within
-- `admission_wait_max_seconds`. Otherwise it is refused BEFORE the wallet gate
-- reserves anything (this trigger is `aa_`, the wallet's is later), with a
-- code the client explains and a hint carrying the estimate.
--
-- ADDITIVE AND INACTIVE: `admission_lanes` starts empty, so nothing changes
-- until a lane is listed. Admin (studio) work is never refused — an admin is
-- who starts the pod. `executor_expected_wait` is readable by a signed-in
-- user so the quote can show the same estimate before anyone approves.

insert into executor_config (key, value) values
  ('admission_lanes',            '[]'),
  ('admission_wait_max_seconds', '600'),
  ('admission_live_seconds',     '60'),
  ('admission_est_seconds',      '{"default": 120, "master_pass": 378, "clip_gen": 195, "video_edit": 195,
                                    "patch_flf": 195, "transition_gen": 195, "orbit_sheet": 196,
                                    "post_upscale": 197, "post_ltx_refine": 139, "tl_render": 1800,
                                    "image_gen": 15, "music_gen": 17, "sfx_gen": 4, "tts": 3,
                                    "v2a_gen": 11, "api_generate": 81}')
on conflict (key) do nothing;

-- Measured warm P50 seconds per job kind (job_timings, 90 days to 2026-10-06);
-- an unknown kind costs the default.
create or replace function _executor_est_seconds(p_kind text) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce((_executor_cfg('admission_est_seconds')->>p_kind)::numeric,
                  (_executor_cfg('admission_est_seconds')->>'default')::numeric, 120)
$$;

-- Live capacity and the work ahead on one lane. Capacity counts registered
-- executor workers with a fresh heartbeat serving the lane, plus the studio
-- pod while its status row is fresh and `running` (it serves every pod lane).
-- A running job counts half its estimate: on average it is half done.
create or replace function executor_expected_wait(p_lane text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_fresh interval := make_interval(secs => coalesce((_executor_cfg('admission_live_seconds'))::text::int, 60));
  v_live int; v_ahead numeric; v_queued int;
begin
  select coalesce(sum(max_active), 0) into v_live from executor_workers
   where state = 'active' and p_lane = any(lanes) and heartbeat_at > now() - v_fresh;
  if p_lane in ('gpu', 'cpu', 'api', 'llm') and exists (
       select 1 from pod_status where state = 'running' and updated_at > now() - v_fresh) then
    v_live := v_live + 1;
  end if;
  select coalesce(sum(_executor_est_seconds(kind)), 0), count(*) into v_ahead, v_queued
    from jobs where lane = p_lane and status = 'queued';
  v_ahead := v_ahead + coalesce((select sum(_executor_est_seconds(kind)) * 0.5
    from jobs where lane = p_lane and status = 'running'), 0);
  return jsonb_build_object(
    'lane', p_lane, 'live', v_live, 'queued', v_queued,
    'ahead_seconds', round(v_ahead),
    'wait_seconds', case when v_live = 0 then null else round(v_ahead / v_live) end,
    'max_seconds', (_executor_cfg('admission_wait_max_seconds'))::text::int,
    'admitting', coalesce(_executor_cfg('admission_lanes') ? p_lane, false));
end $$;

-- The original backpressure (20261004200052), unchanged, with admission
-- appended. Re-created rather than wrapped: `create or replace` keeps the
-- trigger binding and the function's OID.
create or replace function executor_backpressure() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_lanes jsonb := _executor_cfg('backpressure_lanes'); n int; v_payer uuid; v_wait jsonb;
begin
  if new.status <> 'queued' then return new; end if;
  -- runs before set_row_owner: the payer is the PROJECT owner, as the wallet charges
  v_payer := coalesce((select owner_id from projects where id = new.project_id), new.owner_id, auth.uid());
  if v_lanes is not null and v_lanes ? new.lane then
    perform pg_advisory_xact_lock(hashtext('executor_queue:' || new.lane));
    select count(*) into n from jobs where lane = new.lane and status = 'queued';
    if n >= (_executor_cfg('global_queue_max'))::text::int then
      raise exception 'queue_full' using errcode = 'P0001',
        hint = format('the %s queue already holds %s jobs; try again shortly', new.lane, n);
    end if;
    select count(*) into n from jobs where lane = new.lane and status = 'queued'
       and owner_id is not distinct from v_payer;
    if n >= (_executor_cfg('payer_queue_max'))::text::int then
      raise exception 'payer_queue_full' using errcode = 'P0001',
        hint = format('this account already has %s jobs waiting in %s', n, new.lane);
    end if;
  end if;
  -- COSTU-27 admission: members only, configured lanes only.
  if coalesce(_executor_cfg('admission_lanes') ? new.lane, false)
     and v_payer is not null and not _wallet_admin(v_payer) then
    -- Serialise admission per lane: without the lock two members inserting at
    -- the same moment both read the same work-ahead and are both admitted
    -- past the limit (scripts/wallet_testbed/admission_concurrency.py). The
    -- estimate below then runs in a snapshot taken AFTER the lock, so it sees
    -- every job admitted before this one. Re-entrant with the backpressure
    -- lock above. This bounds the ESTIMATE at admission; it is not a promise
    -- about the wait actually observed (capacity can still disappear later).
    perform pg_advisory_xact_lock(hashtext('executor_queue:' || new.lane));
    v_wait := executor_expected_wait(new.lane);
    if (v_wait->>'live')::int = 0 then
      raise exception 'studio_capacity_offline' using errcode = 'P0001',
        hint = format('nothing is running the %s queue right now', new.lane);
    end if;
    if (v_wait->>'wait_seconds')::numeric > (v_wait->>'max_seconds')::numeric then
      raise exception 'queue_wait_exceeded' using errcode = 'P0001',
        hint = format('about %s min of work is ahead in %s (limit %s min)',
          ceil((v_wait->>'wait_seconds')::numeric / 60),
          new.lane, ceil((v_wait->>'max_seconds')::numeric / 60));
    end if;
  end if;
  return new;
end $$;

revoke all on function _executor_est_seconds(text), executor_expected_wait(text) from public, anon;
grant execute on function executor_expected_wait(text) to authenticated, service_role;
grant execute on function _executor_est_seconds(text) to service_role;
