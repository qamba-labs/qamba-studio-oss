-- Serverless GPU capacity for Studio Cloud (2026-11-23).
--
-- Three things a scaled-to-zero RunPod endpoint needs, none of which existed:
--   1. SCOPE. A worker may hold only some models. executor_claim took any
--      queued job on the lane, so a lean worker claimed work it could not
--      render. A worker now declares `meta.models` / `meta.kinds`; absent
--      means "everything", which is what every worker registered before this.
--   2. ADMISSION. Members were admitted only against LIVE capacity, and a
--      scaled-to-zero endpoint has none. `executor_config.serverless` names
--      capacity that can START; a job it fits is admitted with the cold start
--      added to its wait estimate.
--   3. WAKE. Nothing told the endpoint a job was waiting. executor_wake sends
--      one request per claimable job (pg_net, key in the vault), recorded in
--      executor_wakes so a job is woken once and again only after a timeout.
--
-- Off by default: `serverless.enabled` is false and every function returns
-- early. Rollback: scripts/wallet_testbed/rollback_20261123120000.sql.

insert into executor_config(key, value) values ('serverless', '{"enabled": false}'::jsonb)
on conflict (key) do nothing;

-- p_scope is a worker's meta or the serverless config. A missing list fits all.
create or replace function _executor_scope_fit(p_scope jsonb, p_model text, p_kind text) returns boolean
language sql immutable as $$
  select (p_scope is null or jsonb_typeof(p_scope->'models') is distinct from 'array'
          or p_scope->'models' ? coalesce(p_model, ''))
     and (p_scope is null or jsonb_typeof(p_scope->'kinds') is distinct from 'array'
          or p_scope->'kinds' ? coalesce(p_kind, ''))
$$;

-- Live capacity that can take THIS job: fresh workers whose scope fits, plus
-- the legacy pod (which holds every model). Serverless workers are excluded:
-- they live for one job and are what the wake below starts.
create or replace function _executor_live_for(p_lane text, p_model text, p_kind text) returns int
language plpgsql stable security definer set search_path = public as $$
declare v_fresh interval := make_interval(secs => coalesce((_executor_cfg('admission_live_seconds'))::text::int, 60));
        v_live int;
begin
  select coalesce(sum(max_active), 0) into v_live from executor_workers
   where state = 'active' and p_lane = any(lanes) and heartbeat_at > now() - v_fresh
     and coalesce(meta->>'serverless', 'false') <> 'true'
     and _executor_scope_fit(meta, p_model, p_kind);
  if p_lane in ('gpu', 'cpu', 'api', 'llm') and exists (
       select 1 from pod_status where state = 'running' and updated_at > now() - v_fresh) then
    v_live := v_live + 1;
  end if;
  return v_live;
end $$;

-- The serverless config when it is on and this job fits it, else null.
create or replace function _executor_serverless(p_lane text, p_model text, p_kind text) returns jsonb
language sql stable security definer set search_path = public as $$
  select c from (select _executor_cfg('serverless') c) s
   where coalesce((c->>'enabled')::boolean, false) and coalesce(c->>'endpoint_id', '') <> ''
     and coalesce(c->'lanes', '["gpu"]'::jsonb) ? p_lane
     and _executor_scope_fit(c, p_model, p_kind)
$$;

-- executor_expected_wait for one job. Same shape, plus `startable`.
create or replace function executor_expected_wait_for(p_lane text, p_model text, p_kind text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v jsonb := executor_expected_wait(p_lane); v_live int := _executor_live_for(p_lane, p_model, p_kind);
        c jsonb; v_workers int; v_ahead numeric;
begin
  if v_live > 0 then
    return v || jsonb_build_object('live', v_live, 'startable', false,
      'wait_seconds', round((v->>'ahead_seconds')::numeric / v_live));
  end if;
  c := _executor_serverless(p_lane, p_model, p_kind);
  if c is null then
    return v || jsonb_build_object('live', 0, 'startable', false, 'wait_seconds', null);
  end if;
  -- Only work the endpoint can take is ahead of this job on it.
  v_workers := greatest(coalesce((c->>'max_workers')::int, 1), 1);
  select coalesce(sum(_executor_est_seconds(kind) * case status when 'queued' then 1 else 0.5 end), 0)
    into v_ahead from jobs
   where lane = p_lane and status in ('queued', 'running') and _executor_scope_fit(c, model_id, kind);
  return v || jsonb_build_object('live', v_workers, 'startable', true, 'ahead_seconds', round(v_ahead),
    'wait_seconds', round(coalesce((c->>'cold_start_seconds')::numeric, 240) + v_ahead / v_workers));
end $$;

-- executor_claim (20261004201607) with one added line: the worker's scope.
create or replace function executor_claim(p_worker text) returns setof jobs
language plpgsql security definer set search_path = public as $$
declare w executor_workers; candidate jobs; claimed jobs;
        v_lease int := (_executor_cfg('lease_seconds'))::text::int;
        v_aging numeric := (_executor_cfg('aging_seconds'))::text::numeric;
begin
  select * into w from executor_workers where worker_id = p_worker for update;
  if not found or w.state <> 'active' then return; end if;
  update executor_workers set heartbeat_at = now() where worker_id = p_worker;
  if (select count(*) from job_leases where worker_id = p_worker and state = 'active') >= w.max_active then
    return;
  end if;
  for candidate in
    select j.* from jobs j
     where j.status = 'queued' and not j.cancel_requested and j.lane = any (w.lanes)
       and _executor_scope_fit(w.meta, j.model_id, j.kind)
       and not exists (select 1 from unnest(j.depends_on) d join jobs dj on dj.id = d where dj.status <> 'done')
       and not exists (select 1 from credit_reservations r where r.id = j.reservation_id
             and r.meta->>'library_batch_id' is not null
             and (select count(*) from jobs active join credit_reservations ar on ar.id = active.reservation_id
                   where active.status = 'running' and ar.owner_id = r.owner_id and ar.project_id = r.project_id
                     and ar.meta->>'library_batch_id' = r.meta->>'library_batch_id') >= 2)
     order by j.priority - floor(extract(epoch from now() - j.created_at) / v_aging),
              (select count(*) from jobs rj where rj.status = 'running' and rj.owner_id is not distinct from j.owner_id),
              (select max(sl.leased_at) from job_leases sl where sl.owner_id is not distinct from j.owner_id) nulls first,
              j.created_at
     for update skip locked limit 100
  loop
    begin
      update jobs set status = 'running', worker_id = p_worker, attempt = attempt + 1,
             timing = jsonb_set(coalesce(timing, '{}'::jsonb), '{started_at}', to_jsonb(now())),
             updated_at = now()
       where id = candidate.id returning * into claimed;
    exception when sqlstate 'QW002' then continue;  -- the wallet gate refused this one
    end;
    insert into job_leases (job_id, worker_id, attempt, expires_at, owner_id)
    values (claimed.id, p_worker, claimed.attempt, now() + make_interval(secs => v_lease), claimed.owner_id)
    on conflict (job_id) do update set worker_id = excluded.worker_id, attempt = excluded.attempt,
      state = 'active', leased_at = now(), heartbeat_at = now(), expires_at = excluded.expires_at,
      owner_id = excluded.owner_id, provider_ref = null, submitted_at = null, closed_at = null;
    return next claimed; return;
  end loop;
end $$;

-- executor_backpressure (20261007212100) with one changed line: the wait is
-- asked for THIS job, so capacity that cannot render it does not count.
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
    v_wait := executor_expected_wait_for(new.lane, new.model_id, new.kind);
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

-- One row per job the endpoint was told about.
create table if not exists executor_wakes (
  job_id uuid primary key references jobs(id) on delete cascade,
  endpoint_id text not null,
  sent_at timestamptz not null default now(),
  attempts int not null default 1,
  request_id bigint
);
alter table executor_wakes enable row level security;

-- Send one wake per claimable job the endpoint fits and nothing live can take.
-- Idempotent: a job is woken once, and again only after `rewake_seconds` while
-- it is still queued (a worker that started and found the job gone costs the
-- handler's short wait, nothing more). p_job limits it to one job.
create or replace function executor_wake(p_job uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c jsonb := _executor_cfg('serverless'); j record; v_key text; v_req bigint;
        n_sent int := 0; n_live int := 0; v_rewake interval; v_max int;
begin
  if c is null or not coalesce((c->>'enabled')::boolean, false) or coalesce(c->>'endpoint_id', '') = '' then
    return jsonb_build_object('enabled', false);
  end if;
  v_rewake := make_interval(secs => coalesce((c->>'rewake_seconds')::int, 420));
  v_max := coalesce((c->>'max_wakes')::int, 4);
  for j in
    select q.id, q.lane, q.model_id, q.kind from jobs q
      left join executor_wakes w on w.job_id = q.id
     where q.status = 'queued' and not q.cancel_requested and (p_job is null or q.id = p_job)
       and coalesce(c->'lanes', '["gpu"]'::jsonb) ? q.lane
       and _executor_scope_fit(c, q.model_id, q.kind)
       and not exists (select 1 from unnest(q.depends_on) d join jobs dj on dj.id = d where dj.status <> 'done')
       and (w.job_id is null or (w.sent_at < now() - v_rewake and w.attempts < v_max))
     order by q.created_at limit 8
  loop
    if _executor_live_for(j.lane, j.model_id, j.kind) > 0 then n_live := n_live + 1; continue; end if;
    if v_key is null then
      select decrypted_secret into v_key from vault.decrypted_secrets
       where name = coalesce(c->>'secret', 'runpod_api_key');
      if v_key is null then return jsonb_build_object('enabled', true, 'error', 'no_secret'); end if;
    end if;
    v_req := net.http_post(
      url := format('https://api.runpod.ai/v2/%s/run', c->>'endpoint_id'),
      body := jsonb_build_object('input', jsonb_build_object(
        'wait', coalesce((c->>'wait_seconds')::int, 30), 'job', j.id)),
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
      timeout_milliseconds := 10000);
    insert into executor_wakes (job_id, endpoint_id, request_id) values (j.id, c->>'endpoint_id', v_req)
    on conflict (job_id) do update set endpoint_id = excluded.endpoint_id, sent_at = now(),
      attempts = executor_wakes.attempts + 1, request_id = excluded.request_id;
    n_sent := n_sent + 1;
  end loop;
  return jsonb_build_object('enabled', true, 'sent', n_sent, 'live_instead', n_live);
end $$;

-- A wake must never fail the insert that caused it.
create or replace function executor_wake_trigger() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  begin
    if tg_op = 'UPDATE' then delete from executor_wakes where job_id = new.id; end if;  -- a requeue wakes again
    perform executor_wake(new.id);
  exception when others then
    raise warning 'executor_wake skipped: %', sqlerrm;
  end;
  return null;
end $$;

drop trigger if exists zz_executor_wake_insert on jobs;
create trigger zz_executor_wake_insert after insert on jobs
  for each row when (new.status = 'queued') execute function executor_wake_trigger();
drop trigger if exists zz_executor_wake_requeue on jobs;
create trigger zz_executor_wake_requeue after update of status on jobs
  for each row when (new.status = 'queued' and old.status is distinct from 'queued')
  execute function executor_wake_trigger();

-- The endpoint key goes into the vault through the service role, never through
-- a migration or a chat transcript.
create or replace function executor_secret_set(p_name text, p_value text) returns boolean
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if p_name is distinct from 'runpod_api_key' or coalesce(p_value, '') = '' then
    raise exception 'executor_bad_secret' using errcode = '22023';
  end if;
  select id into v_id from vault.secrets where name = p_name;
  if v_id is null then perform vault.create_secret(p_value, p_name, 'RunPod serverless wake (executor_wake)');
  else perform vault.update_secret(v_id, p_value); end if;
  return true;
end $$;

revoke all on function _executor_scope_fit(jsonb, text, text), _executor_live_for(text, text, text),
  _executor_serverless(text, text, text), executor_expected_wait_for(text, text, text),
  executor_wake(uuid), executor_wake_trigger(), executor_secret_set(text, text) from public, anon, authenticated;
grant execute on function executor_expected_wait_for(text, text, text) to authenticated, service_role;
grant execute on function executor_wake(uuid), executor_secret_set(text, text) to service_role;

-- A job whose dependencies finish later is claimable later: sweep each minute.
do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'executor-wake-sweep';
    perform cron.schedule('executor-wake-sweep', '* * * * *', 'select public.executor_wake()');
  end if;
end $$;
