-- COSTU-27 follow-up, found by the executor rehearsal (2026-10-04).
--
-- 1. FAIRNESS ON A ONE-GPU FLEET. executor_claim broke ties between payers by
--    "fewest jobs running". With fleet_max 1 the claiming worker has always
--    released its previous job, so every payer shows 0 running and the order
--    falls through to created_at: one payer's backlog ran in full before the
--    next payer's first job. The tie-break is now the payer served LEAST
--    RECENTLY (job_leases.owner_id + leased_at), after aged priority and
--    after the running count, so a single worker alternates payers within a
--    priority band and a payer never served goes first.
-- 2. A WORKER THAT STOPPED HEARTBEATING is marked 'lost' by the reap instead
--    of reading 'active' forever. Its leases were already taken over; this
--    is the fleet view. Re-registering the same id makes it active again.
--
-- Additive to 20261004200052; service_role only like the rest.

alter table executor_workers drop constraint if exists executor_workers_state_check;
alter table executor_workers add constraint executor_workers_state_check
  check (state in ('active','draining','stopped','lost'));

alter table job_leases add column if not exists owner_id uuid;
update job_leases l set owner_id = j.owner_id from jobs j where j.id = l.job_id and l.owner_id is null;
create index if not exists job_leases_owner_served_idx on job_leases (owner_id, leased_at desc);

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

create or replace function executor_reap() returns jsonb
language plpgsql security definer set search_path = public as $$
declare l job_leases; j jobs; v_max int := (_executor_cfg('max_attempts'))::text::int;
        v_lease int := (_executor_cfg('lease_seconds'))::text::int;
        n_req int := 0; n_q int := 0; n_d int := 0; n_r int := 0; n_f int := 0; n_w int := 0; v_submitted boolean;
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
  update executor_workers set state = 'lost', stopped_at = now()
   where state in ('active','draining') and heartbeat_at < now() - make_interval(secs => v_lease)
     and not exists (select 1 from job_leases al where al.worker_id = executor_workers.worker_id and al.state = 'active');
  get diagnostics n_w = row_count;
  return jsonb_build_object('requeued', n_req, 'quarantined', n_q, 'delivered', n_d,
                            'released', n_r, 'failed', n_f, 'workers_lost', n_w);
end $$;

revoke all on function executor_claim(text) from public, anon, authenticated;
revoke all on function executor_reap() from public, anon, authenticated;
grant execute on function executor_claim(text) to service_role;
grant execute on function executor_reap() to service_role;
