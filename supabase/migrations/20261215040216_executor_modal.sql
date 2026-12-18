-- Studio Cloud on Modal (2026-12-15, docs/modal-migration-plan.md step 3).
--
-- Modal runs the same leased worker RunPod did (worker/executor.py --once).
-- Three things differ, and this migration covers the database's half of each:
--
--   1. THE WAKE. RunPod has a REST call that starts a worker; Modal does not. The
--      app exposes a web endpoint (infra/modal/app.py `wake`) that spawns one,
--      protected by a Modal proxy token. An endpoint in `serverless.endpoints`
--      may now say `"provider": "modal"` and give its `"url"`; executor_wake
--      POSTs {"class", "wait", "job"} there with the Modal-Key / Modal-Secret
--      headers (vault: modal_proxy_key, modal_proxy_secret). No cancel is sent
--      to Modal: a request there does not wait for stock in a pinned data
--      centre, and a stale wake costs one worker start that finds nothing.
--   2. PREEMPTION. Modal stops GPU containers when it needs them and that
--      cannot be switched off. The job's ComfyUI stops with the container, so
--      the reap's "submitted but not delivered -> quarantine" rule (right for a
--      hosted provider that keeps rendering) strands the job. Two fixes:
--        * executor_giveback: a worker told to stop hands its job back
--          (requeued, attempt still counted, comfy_prompt_id cleared);
--        * the reap requeues, instead of quarantining, a local-ComfyUI job
--          whose SERVERLESS worker went silent. A job submitted to a hosted
--          provider (payload.atlas_submission) is still quarantined.
--   3. THE PROVIDER. executor_workers.provider gains 'modal' (fleet_max.modal
--      bounds it, as fleet_max.runpod does RunPod's).
--
-- executor_serverless_check checks fleet limits, secrets and URLs per provider.
--
-- Rollback: scripts/wallet_testbed/rollback_20261215040216.sql.

alter table executor_workers drop constraint if exists executor_workers_provider_check;
alter table executor_workers add constraint executor_workers_provider_check
  check (provider in ('pod', 'runpod', 'modal', 'desktop', 'test'));

-- The config object for one endpoint id ({"id": id} for a bare id).
create or replace function _executor_endpoint_obj(c jsonb, p_id text) returns jsonb
language sql immutable as $$
  select coalesce((
    select case jsonb_typeof(e) when 'object' then e else jsonb_build_object('id', e #>> '{}') end
      from jsonb_array_elements(case when jsonb_typeof(c->'endpoints') = 'array' then c->'endpoints'
                                     else '[]'::jsonb end) e
     where case jsonb_typeof(e) when 'object' then e->>'id' else e #>> '{}' end = p_id
     limit 1), jsonb_build_object('id', p_id))
$$;

create or replace function _executor_endpoint_provider(c jsonb, p_id text) returns text
language sql immutable as $$
  select coalesce(nullif(_executor_endpoint_obj(c, p_id)->>'provider', ''), nullif(c->>'provider', ''), 'runpod')
$$;

-- A worker that is being stopped mid-job hands the job back.
create or replace function executor_giveback(p_job uuid, p_worker text, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare l job_leases; j jobs; v_max int := (_executor_cfg('max_attempts'))::text::int;
begin
  select * into l from job_leases where job_id = p_job and worker_id = p_worker and state = 'active' for update;
  if not found then return jsonb_build_object('given_back', false, 'reason', 'no_active_lease'); end if;
  select * into j from jobs where id = p_job for update;
  if j.status <> 'running' then
    update job_leases set state = 'released', closed_at = now() where job_id = p_job;
    return jsonb_build_object('given_back', false, 'reason', 'not_running');
  end if;
  -- Delivered: the reap completes it from its receipt. Submitted to a hosted
  -- provider: that provider keeps rendering, so the reap reconciles it.
  if j.output_asset_id is not null then
    return jsonb_build_object('given_back', false, 'reason', 'delivered');
  end if;
  if j.payload ? 'atlas_submission' then
    return jsonb_build_object('given_back', false, 'reason', 'hosted_submission');
  end if;
  if j.attempt >= v_max then
    update jobs set status = 'error',
           error_msg = format('the worker was stopped %s times before finishing; not retried', j.attempt),
           updated_at = now() where id = j.id;
    update job_leases set state = 'expired', closed_at = now(),
           meta = meta || jsonb_build_object('given_back', coalesce(p_reason, 'stopped')) where job_id = p_job;
    return jsonb_build_object('given_back', false, 'reason', 'max_attempts', 'attempt', j.attempt);
  end if;
  update jobs set status = 'queued', worker_id = null, comfy_prompt_id = null, progress = 0,
         progress_note = 'the machine was stopped mid-run; requeued', updated_at = now()
   where id = j.id;
  update job_leases set state = 'expired', closed_at = now(),
         meta = meta || jsonb_build_object('given_back', coalesce(p_reason, 'stopped')) where job_id = p_job;
  return jsonb_build_object('given_back', true, 'attempt', j.attempt);
end $$;

-- executor_reap (20261004201607) with one added branch: a serverless worker's
-- local-ComfyUI job is requeued, not quarantined (its ComfyUI died with it).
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
    elsif v_submitted and not (j.payload ? 'atlas_submission') and j.attempt < v_max
          and exists (select 1 from executor_workers w
                       where w.worker_id = l.worker_id and w.meta->>'serverless' = 'true') then
      update jobs set status = 'queued', worker_id = null, comfy_prompt_id = null, progress = 0,
             progress_note = 'the worker''s machine was lost mid-render; requeued', updated_at = now()
       where id = j.id;
      update job_leases set state = 'expired', closed_at = now() where job_id = l.job_id; n_req := n_req + 1;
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

-- executor_wake (20261211120000) with a second provider. The endpoint choice,
-- warm-endpoint preference, fail-over and re-wake are unchanged; what differs
-- per endpoint is how the request is sent and whether a replaced one is cancelled.
create or replace function executor_wake(p_job uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c jsonb := _executor_cfg('serverless'); eps text[] := _executor_endpoints(c);
        j record; v_rp_key text; v_mkey text; v_msec text; v_req bigint; v_target text; v_tried text[];
        v_rid text; v_sticky text; v_ep jsonb; v_prov text;
        n_sent int := 0; n_live int := 0; n_failover int := 0;
        v_rewake interval; v_failover interval; v_idle interval; v_max int;
begin
  if c is null or not coalesce((c->>'enabled')::boolean, false) or cardinality(eps) = 0 then
    return jsonb_build_object('enabled', false);
  end if;
  v_rewake := make_interval(secs => coalesce((c->>'rewake_seconds')::int, 420));
  v_failover := make_interval(secs => coalesce((c->>'failover_seconds')::int, 150));
  v_idle := make_interval(secs => coalesce((c->>'idle_seconds')::int, 300));
  v_max := coalesce((c->>'max_wakes')::int, 4);
  for j in
    select q.id, q.lane, q.model_id, q.kind, w.job_id is not null as woken, f.feps, f.gpu,
           w.tried, w.endpoint_id as last_endpoint, w.request_id as last_request
      from jobs q left join executor_wakes w on w.job_id = q.id
      cross join lateral (select g.gpu, _executor_endpoints_for(c, g.gpu) as feps
                            from (select _executor_job_gpu(q.lane, q.model_id, q.kind, q.payload) as gpu) g) f
     where q.status = 'queued' and not q.cancel_requested and (p_job is null or q.id = p_job)
       and coalesce(c->'lanes', '["gpu"]'::jsonb) ? q.lane
       and _executor_scope_fit(c, q.model_id, q.kind)
       and cardinality(f.feps) > 0
       and not exists (select 1 from unnest(q.depends_on) d join jobs dj on dj.id = d where dj.status <> 'done')
       and (w.job_id is null
            or (w.sent_at < now() - v_failover and exists (select 1 from unnest(f.feps) e where e <> all (w.tried)))
            or (w.sent_at < now() - v_rewake and w.attempts < v_max))
     order by q.created_at limit 8
  loop
    if _executor_live_for(j.lane, j.model_id, j.kind) > 0 then n_live := n_live + 1; continue; end if;
    v_sticky := null;
    select meta->>'endpoint' into v_sticky from executor_workers
     where meta->>'serverless' = 'true' and meta->>'endpoint' = any (j.feps)
       and greatest(heartbeat_at, coalesce(stopped_at, heartbeat_at)) > now() - v_idle
     order by greatest(heartbeat_at, coalesce(stopped_at, heartbeat_at)) desc limit 1;
    if not j.woken then
      v_target := coalesce(v_sticky, j.feps[1]); v_tried := array[v_target];
    else
      select e into v_target from unnest(j.feps) with ordinality u(e, n) where e <> all (j.tried) order by n limit 1;
      if v_target is not null then
        v_tried := j.tried || v_target; n_failover := n_failover + 1;
      else
        v_target := coalesce(v_sticky, j.feps[1]); v_tried := array[v_target];
      end if;
      -- Take back the request this one replaces, on RunPod only (see the header).
      if j.last_endpoint is not null and _executor_endpoint_provider(c, j.last_endpoint) = 'runpod' then
        begin
          if v_rp_key is null then
            select decrypted_secret into v_rp_key from vault.decrypted_secrets
             where name = coalesce(c->>'secret', 'runpod_api_key');
          end if;
          select (r.content::jsonb)->>'id' into v_rid from net._http_response r where r.id = j.last_request;
          if v_rid is not null and v_rp_key is not null then
            perform net.http_post(
              url := format('https://api.runpod.ai/v2/%s/cancel/%s', j.last_endpoint, v_rid),
              body := '{}'::jsonb,
              headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_rp_key),
              timeout_milliseconds := 10000);
          end if;
        exception when others then null;
        end;
      end if;
    end if;
    v_ep := _executor_endpoint_obj(c, v_target);
    v_prov := _executor_endpoint_provider(c, v_target);
    if v_prov = 'modal' then
      if v_mkey is null or v_msec is null then
        select decrypted_secret into v_mkey from vault.decrypted_secrets where name = 'modal_proxy_key';
        select decrypted_secret into v_msec from vault.decrypted_secrets where name = 'modal_proxy_secret';
        if v_mkey is null or v_msec is null then
          return jsonb_build_object('enabled', true, 'error', 'no_secret', 'provider', 'modal');
        end if;
      end if;
      if coalesce(v_ep->>'url', '') not like 'https://%' then
        return jsonb_build_object('enabled', true, 'error', 'no_url', 'endpoint', v_target);
      end if;
      v_req := net.http_post(
        url := v_ep->>'url',
        body := jsonb_build_object('class', case when j.gpu then 'gpu' else 'cpu' end,
                                   'wait', coalesce((c->>'wait_seconds')::int, 30), 'job', j.id),
        headers := jsonb_build_object('Content-Type', 'application/json', 'Modal-Key', v_mkey, 'Modal-Secret', v_msec),
        timeout_milliseconds := 20000);
    else
      if v_rp_key is null then
        select decrypted_secret into v_rp_key from vault.decrypted_secrets
         where name = coalesce(c->>'secret', 'runpod_api_key');
        if v_rp_key is null then return jsonb_build_object('enabled', true, 'error', 'no_secret'); end if;
      end if;
      v_req := net.http_post(
        url := format('https://api.runpod.ai/v2/%s/run', v_target),
        body := jsonb_build_object('input', jsonb_build_object(
          'wait', coalesce((c->>'wait_seconds')::int, 30), 'job', j.id)),
        headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_rp_key),
        timeout_milliseconds := 10000);
    end if;
    insert into executor_wakes (job_id, endpoint_id, request_id, tried) values (j.id, v_target, v_req, v_tried)
    on conflict (job_id) do update set endpoint_id = excluded.endpoint_id, sent_at = now(),
      attempts = executor_wakes.attempts + 1, request_id = excluded.request_id, tried = excluded.tried;
    n_sent := n_sent + 1;
  end loop;
  return jsonb_build_object('enabled', true, 'sent', n_sent, 'failover', n_failover, 'live_instead', n_live);
end $$;

-- executor_serverless_check (20261211120000), per provider: each provider's
-- endpoints against its own fleet limit and its own secrets, and a Modal
-- endpoint must name its URL.
create or replace function executor_serverless_check() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c jsonb := _executor_cfg('serverless'); eps text[] := _executor_endpoints(c);
        v_workers int := greatest(coalesce((c->>'max_workers')::int, 1), 1);
        out jsonb := '[]'::jsonb; r record; v_fleet int; v_has boolean; e text;
begin
  if c is null or not coalesce((c->>'enabled')::boolean, false) then
    return jsonb_build_array('serverless is off');
  end if;
  if cardinality(eps) = 0 then out := out || jsonb_build_array('no endpoint is named (endpoints or endpoint_id)'); end if;
  for r in
    select p, sum(n)::int as n from (
      select _executor_endpoint_provider(c, x) as p,
             greatest(coalesce((_executor_endpoint_obj(c, x)->>'max_workers')::int, v_workers), 1) as n
        from unnest(eps) x) s group by p order by p
  loop
    if r.p not in ('runpod', 'modal') then
      out := out || jsonb_build_array(format('endpoint provider %s is unknown: its jobs are never woken', r.p));
      continue;
    end if;
    begin
      if r.p = 'modal' then
        select count(*) = 2 into v_has from vault.secrets where name in ('modal_proxy_key', 'modal_proxy_secret');
      else
        select exists (select 1 from vault.secrets where name = coalesce(c->>'secret', 'runpod_api_key')) into v_has;
      end if;
    exception when others then v_has := false;
    end;
    if not v_has then
      out := out || jsonb_build_array(case r.p when 'modal'
        then 'the Modal proxy token is not in the vault (executor_secret_set modal_proxy_key / modal_proxy_secret)'
        else 'the endpoint key is not in the vault (executor_secret_set)' end);
    end if;
    v_fleet := coalesce((_executor_cfg('fleet_max')->>r.p)::int, 0);
    if v_fleet < r.n then
      out := out || jsonb_build_array(format(
        'fleet_max.%s is %s but the endpoints may start %s workers; the extra ones are refused at registration',
        r.p, v_fleet, r.n));
    end if;
  end loop;
  foreach e in array eps loop
    if _executor_endpoint_provider(c, e) = 'modal' and coalesce(_executor_endpoint_obj(c, e)->>'url', '') not like 'https://%' then
      out := out || jsonb_build_array(format('Modal endpoint %s has no https url: it is never woken', e));
    end if;
  end loop;
  if cardinality(eps) > 0 and cardinality(_executor_endpoints_for(c, true)) = 0 then
    out := out || jsonb_build_array('no endpoint takes GPU jobs: renders will never be woken');
  end if;
  if cardinality(eps) > 0 and cardinality(_executor_endpoints_for(c, false)) = 0 then
    out := out || jsonb_build_array('no endpoint takes CPU jobs: ingest, assembly and provider calls will never be woken');
  end if;
  if jsonb_typeof(c->'models') is distinct from 'array' then
    out := out || jsonb_build_array('no model list: every model is admitted, including ones the volume may not hold');
  end if;
  return out;
end $$;

-- The vault takes the Modal proxy token too, through the service role only.
create or replace function executor_secret_set(p_name text, p_value text) returns boolean
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if p_name not in ('runpod_api_key', 'modal_proxy_key', 'modal_proxy_secret') or coalesce(p_value, '') = '' then
    raise exception 'executor_bad_secret' using errcode = '22023';
  end if;
  select id into v_id from vault.secrets where name = p_name;
  if v_id is null then perform vault.create_secret(p_value, p_name, case p_name
      when 'runpod_api_key' then 'RunPod serverless wake (executor_wake)'
      else 'Modal wake endpoint proxy token (executor_wake)' end);
  else perform vault.update_secret(v_id, p_value); end if;
  return true;
end $$;

revoke all on function _executor_endpoint_obj(jsonb, text), _executor_endpoint_provider(jsonb, text),
  executor_giveback(uuid, text, text), executor_reap(), executor_wake(uuid), executor_serverless_check(),
  executor_secret_set(text, text) from public, anon, authenticated;
grant execute on function executor_giveback(uuid, text, text), executor_reap(), executor_wake(uuid),
  executor_serverless_check(), executor_secret_set(text, text) to service_role;
