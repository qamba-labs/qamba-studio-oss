-- COSTU-27 — production executor contract: registered workers, attempt
-- leases with heartbeats, crash takeover, drain, a fleet ceiling, queue
-- backpressure and aged payer round-robin (docs/costu/studio-cloud-execution-adr.md,
-- "Queue, leases and scaling contract").
--
-- ADDITIVE AND INACTIVE. Nothing here changes how the existing pod claims work
-- (claim_next_job / claim_next_job_of_kind are untouched). A worker opts in by
-- registering and claiming through executor_claim(); backpressure applies only
-- to the lanes listed in executor_config.backpressure_lanes, which is empty.
--
-- Every function is SECURITY DEFINER and executable by service_role only:
-- workers hold the service key, browsers never call these.

create table if not exists executor_config (
  key   text primary key,
  value jsonb not null
);
insert into executor_config (key, value) values
  ('fleet_max',          '{"pod": 1, "runpod": 1}'),
  ('lease_seconds',      '180'),
  ('heartbeat_seconds',  '30'),
  ('aging_seconds',      '600'),
  ('max_attempts',       '3'),
  ('global_queue_max',   '32'),
  ('payer_queue_max',    '8'),
  ('backpressure_lanes', '[]')
on conflict (key) do nothing;

create table if not exists executor_workers (
  worker_id    text primary key,
  provider     text not null default 'pod' check (provider in ('pod','runpod','desktop','test')),
  lanes        text[] not null,
  region       text,
  gpu          text,
  state        text not null default 'active' check (state in ('active','draining','stopped')),
  max_active   int  not null default 1 check (max_active between 1 and 4),
  started_at   timestamptz not null default now(),
  heartbeat_at timestamptz not null default now(),
  stopped_at   timestamptz,
  meta         jsonb not null default '{}'::jsonb
);

create table if not exists job_leases (
  job_id       uuid primary key references jobs(id) on delete cascade,
  worker_id    text not null references executor_workers(worker_id),
  attempt      int  not null,
  state        text not null default 'active'
               check (state in ('active','released','expired','quarantined','delivered')),
  leased_at    timestamptz not null default now(),
  heartbeat_at timestamptz not null default now(),
  expires_at   timestamptz not null,
  provider_ref text,
  submitted_at timestamptz,
  closed_at    timestamptz,
  meta         jsonb not null default '{}'::jsonb
);
create index if not exists job_leases_active_idx on job_leases (expires_at) where state = 'active';
create index if not exists job_leases_worker_idx on job_leases (worker_id) where state = 'active';

alter table executor_config  enable row level security;
alter table executor_workers enable row level security;
alter table job_leases       enable row level security;
-- no policies: only service_role (which bypasses RLS) and these functions read them

create or replace function _executor_cfg(p_key text) returns jsonb
language sql stable security definer set search_path = public as $$
  select value from executor_config where key = p_key
$$;

-- A worker announces itself. The fleet ceiling counts LIVE workers (a
-- heartbeat inside one lease) of the same provider; a returning worker id
-- re-registers in place, so a restart is not a second fleet member.
create or replace function executor_register(p_worker text, p_provider text, p_lanes text[],
                                             p_region text default null, p_gpu text default null,
                                             p_max_active int default 1, p_meta jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_live int; v_max int; v_lease int := (_executor_cfg('lease_seconds'))::text::int;
begin
  if p_worker is null or length(p_worker) not between 3 and 120 or coalesce(cardinality(p_lanes), 0) = 0 then
    raise exception 'executor_bad_registration' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('executor_fleet:' || p_provider));
  v_max := coalesce((_executor_cfg('fleet_max')->>p_provider)::int, 0);
  select count(*) into v_live from executor_workers
   where provider = p_provider and state in ('active','draining') and worker_id <> p_worker
     and heartbeat_at > now() - make_interval(secs => v_lease);
  if v_live >= v_max then
    return jsonb_build_object('registered', false, 'refusal', 'fleet_full', 'live', v_live, 'fleet_max', v_max);
  end if;
  insert into executor_workers (worker_id, provider, lanes, region, gpu, max_active, meta)
  values (p_worker, p_provider, p_lanes, p_region, p_gpu, coalesce(p_max_active, 1), coalesce(p_meta, '{}'::jsonb))
  on conflict (worker_id) do update set provider = excluded.provider, lanes = excluded.lanes,
    region = excluded.region, gpu = excluded.gpu, max_active = excluded.max_active, meta = excluded.meta,
    state = 'active', heartbeat_at = now(), stopped_at = null;
  return jsonb_build_object('registered', true, 'live', v_live + 1, 'fleet_max', v_max,
    'lease_seconds', v_lease, 'heartbeat_seconds', (_executor_cfg('heartbeat_seconds'))::text::int);
end $$;

-- Claim one job under a lease. Same eligibility as the pod's claim (queued,
-- not canceling, dependencies done, the library-batch concurrency bound),
-- ordered by AGED priority (one priority step per aging_seconds waited, so a
-- trial job eventually runs), then the payer with the fewest jobs running
-- (round-robin across accounts), then age. A draining or stopped worker, or
-- one already at max_active, claims nothing.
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
       and not exists (select 1 from unnest(j.depends_on) d join jobs dj on dj.id = d where dj.status <> 'done')
       and not exists (select 1 from credit_reservations r where r.id = j.reservation_id
             and r.meta->>'library_batch_id' is not null
             and (select count(*) from jobs active join credit_reservations ar on ar.id = active.reservation_id
                   where active.status = 'running' and ar.owner_id = r.owner_id and ar.project_id = r.project_id
                     and ar.meta->>'library_batch_id' = r.meta->>'library_batch_id') >= 2)
     order by j.priority - floor(extract(epoch from now() - j.created_at) / v_aging),
              (select count(*) from jobs rj where rj.status = 'running' and rj.owner_id is not distinct from j.owner_id),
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
    insert into job_leases (job_id, worker_id, attempt, expires_at)
    values (claimed.id, p_worker, claimed.attempt, now() + make_interval(secs => v_lease))
    on conflict (job_id) do update set worker_id = excluded.worker_id, attempt = excluded.attempt,
      state = 'active', leased_at = now(), heartbeat_at = now(), expires_at = excluded.expires_at,
      provider_ref = null, submitted_at = null, closed_at = null;
    return next claimed; return;
  end loop;
end $$;

-- Keep a lease alive (every heartbeat_seconds). Records the provider/ComfyUI
-- reference the moment one exists, BEFORE the worker waits on it. A lease the
-- worker no longer holds answers lost=true: stop and do not publish.
create or replace function executor_heartbeat(p_job uuid, p_worker text, p_provider_ref text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare l job_leases; v_lease int := (_executor_cfg('lease_seconds'))::text::int; v_cancel boolean;
begin
  update executor_workers set heartbeat_at = now() where worker_id = p_worker;
  select * into l from job_leases where job_id = p_job for update;
  if not found or l.state <> 'active' or l.worker_id <> p_worker then
    return jsonb_build_object('lost', true);
  end if;
  update job_leases set heartbeat_at = now(), expires_at = now() + make_interval(secs => v_lease),
         provider_ref = coalesce(p_provider_ref, provider_ref),
         submitted_at = case when p_provider_ref is not null and submitted_at is null then now() else submitted_at end
   where job_id = p_job;
  select cancel_requested into v_cancel from jobs where id = p_job;
  return jsonb_build_object('lost', false, 'cancel_requested', coalesce(v_cancel, false));
end $$;

-- The worker is done with a job (its status is already terminal or published).
create or replace function executor_release(p_job uuid, p_worker text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update job_leases set state = 'released', closed_at = now()
   where job_id = p_job and worker_id = p_worker and state = 'active';
  return found;
end $$;

-- Crash takeover, run by any live worker (or a scheduler) on an interval.
-- For each expired active lease:
--   * the job already finished             -> lease released
--   * delivery is durable (output asset)   -> job completed from its receipt, never rendered again
--   * nothing was submitted                -> requeued for another worker (bounded by max_attempts)
--   * a submission exists but no delivery  -> QUARANTINED for reconciliation; never resubmitted
create or replace function executor_reap() returns jsonb
language plpgsql security definer set search_path = public as $$
declare l job_leases; j jobs; v_max int := (_executor_cfg('max_attempts'))::text::int;
        n_req int := 0; n_q int := 0; n_d int := 0; n_r int := 0; n_f int := 0; v_submitted boolean;
begin
  for l in select * from job_leases where state = 'active' and expires_at < now() for update skip locked loop
    select * into j from jobs where id = l.job_id for update;
    v_submitted := l.provider_ref is not null or j.comfy_prompt_id is not null
                   or (j.payload ? 'atlas_submission');
    if j.status in ('done','error','canceled') then
      update job_leases set state = 'released', closed_at = now() where job_id = l.job_id; n_r := n_r + 1;
    elsif j.output_asset_id is not null then
      update jobs set status = 'done', progress = 1,
             progress_note = 'completed from its durable delivery after the worker lease expired',
             updated_at = now() where id = j.id;
      update job_leases set state = 'delivered', closed_at = now() where job_id = l.job_id; n_d := n_d + 1;
    elsif v_submitted then
      update jobs set progress_note = 'worker lost after submission; reconciling, not resubmitting',
             updated_at = now() where id = j.id;
      update job_leases set state = 'quarantined', closed_at = now() where job_id = l.job_id; n_q := n_q + 1;
    elsif j.attempt >= v_max then
      update jobs set status = 'error', error_msg = format('worker lost %s times before submission; not retried', j.attempt),
             updated_at = now() where id = j.id;
      update job_leases set state = 'expired', closed_at = now() where job_id = l.job_id; n_f := n_f + 1;
    else
      update jobs set status = 'queued', worker_id = null,
             progress_note = 'worker lost before submission; requeued', updated_at = now() where id = j.id;
      update job_leases set state = 'expired', closed_at = now() where job_id = l.job_id; n_req := n_req + 1;
    end if;
  end loop;
  return jsonb_build_object('requeued', n_req, 'quarantined', n_q, 'delivered', n_d,
                            'released', n_r, 'failed', n_f);
end $$;

-- Resolve a quarantined attempt from provider evidence: delivered (the
-- worker re-published its output) or lost (the provider holds no result).
create or replace function executor_resolve_quarantine(p_job uuid, p_outcome text, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare l job_leases;
begin
  select * into l from job_leases where job_id = p_job and state = 'quarantined' for update;
  if not found then raise exception 'not_quarantined' using errcode = 'P0002'; end if;
  if p_outcome = 'delivered' then
    if (select output_asset_id from jobs where id = p_job) is null then
      raise exception 'delivery_not_recorded' using errcode = 'P0001';
    end if;
    update jobs set status = 'done', progress = 1, updated_at = now() where id = p_job;
    update job_leases set state = 'delivered', meta = meta || jsonb_build_object('resolution', p_note) where job_id = p_job;
  elsif p_outcome = 'lost' then
    update jobs set status = 'error', error_msg = coalesce(p_note, 'provider holds no result for the lost attempt'),
           updated_at = now() where id = p_job;
    update job_leases set state = 'expired', meta = meta || jsonb_build_object('resolution', p_note) where job_id = p_job;
  else
    raise exception 'bad_outcome' using errcode = '22023';
  end if;
  return jsonb_build_object('job', p_job, 'outcome', p_outcome);
end $$;

-- Drain: stop claiming; the worker finishes or durably reconciles its active
-- attempt, then deregisters. Returns how many leases it still holds.
create or replace function executor_drain(p_worker text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  update executor_workers set state = 'draining', heartbeat_at = now() where worker_id = p_worker and state = 'active';
  return jsonb_build_object('worker', p_worker,
    'active_leases', (select count(*) from job_leases where worker_id = p_worker and state = 'active'));
end $$;

create or replace function executor_deregister(p_worker text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  select count(*) into n from job_leases where worker_id = p_worker and state = 'active';
  if n > 0 then return jsonb_build_object('stopped', false, 'active_leases', n); end if;
  update executor_workers set state = 'stopped', stopped_at = now() where worker_id = p_worker;
  return jsonb_build_object('stopped', found);
end $$;

-- Queue backpressure for the configured lanes: at most global_queue_max
-- queued jobs per lane and payer_queue_max per payer. Excess work is refused
-- with a clear code, BEFORE the wallet gate reserves anything.
create or replace function executor_backpressure() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_lanes jsonb := _executor_cfg('backpressure_lanes'); n int; v_payer uuid;
begin
  if new.status <> 'queued' or v_lanes is null or not (v_lanes ? new.lane) then return new; end if;
  -- runs before set_row_owner: the payer is the PROJECT owner, as the wallet charges
  v_payer := coalesce((select owner_id from projects where id = new.project_id), new.owner_id, auth.uid());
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
  return new;
end $$;
drop trigger if exists aa_executor_backpressure on jobs;
create trigger aa_executor_backpressure before insert on jobs
  for each row execute function executor_backpressure();

revoke all on table executor_config, executor_workers, job_leases from public, anon, authenticated;
revoke all on function _executor_cfg(text), executor_register(text,text,text[],text,text,int,jsonb),
  executor_claim(text), executor_heartbeat(uuid,text,text), executor_release(uuid,text), executor_reap(),
  executor_resolve_quarantine(uuid,text,text), executor_drain(text), executor_deregister(text)
  from public, anon, authenticated;
grant execute on function executor_register(text,text,text[],text,text,int,jsonb), executor_claim(text),
  executor_heartbeat(uuid,text,text), executor_release(uuid,text), executor_reap(),
  executor_resolve_quarantine(uuid,text,text), executor_drain(text), executor_deregister(text)
  to service_role;
