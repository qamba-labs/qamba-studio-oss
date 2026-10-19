-- COSTU-23/35/58: bind a paid enqueue retry to its original actor, scope,
-- immutable jobs and approved ceiling. Existing live migrations are unchanged.
-- No historical request identity can be reconstructed safely from a billed
-- job (its payload was stamped/may now contain execution data). Such keys fail
-- closed; callers must inspect their existing receipt/job IDs, not auto-retry
-- with a new key.
create or replace function _wallet_library_batch_id(p_jobs jsonb) returns text
language plpgsql immutable set search_path=public as $$
declare b text; n int; x jsonb; idx int; seen int[] := '{}';
begin
  if jsonb_typeof(p_jobs) is distinct from 'array' then return null; end if;
  if not exists(select 1 from jsonb_array_elements(p_jobs) j where j->'payload' ? 'batch') then return null; end if;
  b := p_jobs#>>'{0,payload,batch,id}';
  n := (p_jobs#>>'{0,payload,batch,count}')::int;
  if _uuid_or_null(b) is null or n is null or n < 2 or n > 8 or jsonb_array_length(p_jobs) > n then
    raise exception 'invalid library batch (2-8 outputs)' using errcode='22023';
  end if;
  for x in select * from jsonb_array_elements(p_jobs) loop
    idx := (x#>>'{payload,batch,index}')::int;
    if (x#>>'{payload,batch,id}') is distinct from b or (x#>>'{payload,batch,count}')::int is distinct from n
        or idx is null or idx < 0 or idx >= n or idx=any(seen) then
      raise exception 'inconsistent library batch' using errcode='22023';
    end if;
    seen := seen || idx;
  end loop;
  return b;
end $$;

create or replace function enqueue_paid_jobs(p_project uuid, p_jobs jsonb,
                                             p_idempotency_key text default null,
                                             p_max_micro bigint default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_owner uuid;
  v_share project_shares;
  v_prev credit_reservations;
  v_identity text;
  v_result jsonb;
  v_batch text;
begin
  if v_uid is null then raise exception 'not signed in' using errcode='42501'; end if;
  if p_max_micro < 0 then raise exception 'negative approval ceiling' using errcode='22023'; end if;
  if p_idempotency_key is not null and (length(p_idempotency_key) = 0 or length(p_idempotency_key) > 200) then
    raise exception 'invalid idempotency key' using errcode='22023';
  end if;
  select owner_id into v_owner from projects where id=p_project;
  if v_owner is null then raise exception 'project not found' using errcode='P0002'; end if;
  if v_owner <> v_uid then
    select * into v_share from project_shares where project_id=p_project and user_id=v_uid;
    if not found or v_share.role <> 'editor' then
      raise exception 'you cannot queue work in this project' using errcode='42501';
    end if;
    if not (_wallet_admin(v_owner) or _wallet_admin(v_uid)) and not v_share.can_spend then
      raise exception 'spend_not_allowed' using errcode='42501';
    end if;
  end if;
  -- Serialize the receipt check and insert with the same lock as every spend.
  perform _wallet_account(v_owner);
  v_batch := _wallet_library_batch_id(p_jobs);
  v_identity := encode(sha256(convert_to(jsonb_build_object(
    'version',1,'kind','jobs','actor',v_uid,'project',p_project,
    'jobs',p_jobs,'approved_micro',p_max_micro)::text,'UTF8')),'hex');
  if p_idempotency_key is not null then
    select * into v_prev from credit_reservations
      where owner_id=v_owner and idempotency_key=p_idempotency_key;
    if found then
      if v_prev.meta->>'request_identity' is null then
        raise exception 'legacy_idempotency_requires_status' using errcode='P0001',
          hint='Inspect the original reservation and its job IDs; do not automatically create a new request.';
      end if;
      if v_prev.kind <> 'jobs' or v_prev.actor_id is distinct from v_uid
          or v_prev.project_id is distinct from p_project
          or v_prev.meta->>'request_identity' <> v_identity then
        raise exception 'idempotency_conflict' using errcode='22023',
          hint='This key already belongs to different work or a different approval.';
      end if;
      return coalesce(v_prev.quote,'{}'::jsonb) || jsonb_build_object(
        'replayed',true,'reservation_id',v_prev.id);
    end if;
  end if;
  v_result := _enqueue_core(p_project,p_jobs,p_idempotency_key,p_max_micro,false);
  update credit_reservations set meta=meta || jsonb_build_object(
    'request_identity_version',1,'request_identity',v_identity)
    || case when v_batch is not null then jsonb_build_object('library_batch_id',v_batch,'max_in_flight',2) else '{}'::jsonb end
    where id=(v_result->>'reservation_id')::uuid;
  return v_result;
end $$;

revoke all on function enqueue_paid_jobs(uuid,jsonb,text,bigint) from public,anon;
grant execute on function enqueue_paid_jobs(uuid,jsonb,text,bigint) to authenticated,service_role;

-- Count running jobs across the group's initial request AND later retry
-- reservations. A per-group transaction lock makes the check race-safe for
-- worker RPCs, browser local-lane claims and direct hosted-edge execution.
create or replace function jobs_wallet_batch_slot() returns trigger
language plpgsql security definer set search_path=public as $$
declare r credit_reservations; active int;
begin
  if new.status <> 'running' or old.status='running' then return new; end if;
  select * into r from credit_reservations where id=new.reservation_id;
  if not found or r.meta->>'library_batch_id' is null then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'qamba-batch:'||r.owner_id::text||':'||r.project_id::text||':'||(r.meta->>'library_batch_id'),0));
  select count(*) into active from jobs j join credit_reservations cr on cr.id=j.reservation_id
    where j.status='running' and j.id<>new.id and cr.owner_id=r.owner_id and cr.project_id=r.project_id
      and cr.meta->>'library_batch_id'=r.meta->>'library_batch_id';
  if active>=2 then raise exception 'batch_concurrency_limit' using errcode='QW002'; end if;
  return new;
end $$;
drop trigger if exists jobs_wallet_batch_slot on jobs;
create trigger jobs_wallet_batch_slot before update of status on jobs
  for each row execute function jobs_wallet_batch_slot();
create index if not exists jobs_running_reservation_idx on jobs(reservation_id) where status='running';

-- Skip a busy group and continue to unrelated eligible work. Catch only the
-- specific slot refusal; all other job/wallet errors remain visible.
create or replace function _wallet_claim_job(p_lanes text[],p_kinds text[],p_worker text)
returns setof jobs language plpgsql security definer set search_path=public as $$
declare candidate jobs; claimed jobs;
begin
  for candidate in select j.* from jobs j
    where j.status='queued' and not j.cancel_requested
      and (p_lanes is null or j.lane=any(p_lanes))
      and (p_kinds is null or j.kind=any(p_kinds))
      and not exists(select 1 from credit_reservations r where r.id=j.reservation_id
        and r.meta->>'library_batch_id' is not null
        and (select count(*) from jobs active join credit_reservations ar on ar.id=active.reservation_id
          where active.status='running' and ar.owner_id=r.owner_id and ar.project_id=r.project_id
            and ar.meta->>'library_batch_id'=r.meta->>'library_batch_id')>=2)
      and not exists(select 1 from unnest(j.depends_on) d join jobs dj on dj.id=d where dj.status<>'done')
    order by j.priority,j.created_at for update skip locked limit 100 loop
    begin
      update jobs set status='running',worker_id=p_worker,attempt=attempt+1,
        timing=jsonb_set(coalesce(timing,'{}'::jsonb),'{started_at}',to_jsonb(now())),updated_at=now()
        where id=candidate.id returning * into claimed;
    exception when sqlstate 'QW002' then continue;
    end;
    return next claimed; return;
  end loop;
end $$;
create or replace function claim_next_job(p_lanes text[],p_worker text) returns setof jobs
language sql security definer set search_path=public as $$
  select * from _wallet_claim_job(p_lanes,null,p_worker)
$$;
create or replace function claim_next_job_of_kind(p_kinds text[],p_worker text) returns setof jobs
language sql security definer set search_path=public as $$
  select * from _wallet_claim_job(null,p_kinds,p_worker)
$$;

-- A caller can reach the hosted edge before the desktop claims the local
-- lane. That request must acquire a running slot too, before a provider call.
create or replace function wallet_begin_hosted(p_job uuid,p_actor uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare j jobs; c credit_charges;
begin
  if p_actor is null then raise exception 'not signed in' using errcode='42501'; end if;
  select * into j from jobs where id=p_job for update;
  if not found or j.kind<>'image_gen' or j.lane<>'local' then
    raise exception 'not a hosted image job' using errcode='42501';
  end if;
  if j.owner_id<>p_actor and not exists(select 1 from project_shares where project_id=j.project_id
    and user_id=p_actor and role='editor' and can_spend) then
    raise exception 'spend_not_allowed' using errcode='42501';
  end if;
  select * into c from credit_charges where job_id=j.id for update;
  if not found or c.owner_id<>j.owner_id then raise exception 'no wallet authorization' using errcode='42501'; end if;
  if c.execution_result is not null then return jsonb_build_object('replayed',true,'result',c.execution_result); end if;
  if c.status<>'pending' or j.status not in ('queued','running') or j.cancel_requested then
    raise exception 'job no longer payable' using errcode='42501';
  end if;
  if c.execution_started_at is not null then raise exception 'hosted_execution_uncertain' using errcode='P0001'; end if;
  if j.status='queued' then update jobs set status='running' where id=j.id; end if;
  update credit_charges set execution_started_at=now() where id=c.id;
  return jsonb_build_object('replayed',false);
end $$;

revoke all on function _wallet_library_batch_id(jsonb),jobs_wallet_batch_slot(),_wallet_claim_job(text[],text[],text)
  from public,anon,authenticated;
revoke all on function claim_next_job(text[],text),claim_next_job_of_kind(text[],text),wallet_begin_hosted(uuid,uuid)
  from public,anon,authenticated;
grant execute on function claim_next_job(text[],text),claim_next_job_of_kind(text[],text),wallet_begin_hosted(uuid,uuid) to service_role;
