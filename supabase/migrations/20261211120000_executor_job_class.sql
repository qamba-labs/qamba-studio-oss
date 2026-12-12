-- Studio Cloud: a GPU worker for rendering, a CPU worker for the rest (2026-12-11).
--
-- Every queued job woke the same 96 GB GPU worker, so an asset ingest or a
-- provider call paid a GPU cold start (~$0.10-0.15) before seconds of work.
-- A job now has a CLASS (does it need the GPU?), and an endpoint may say which
-- class it serves:
--   * `serverless.endpoints` entries may be objects {"id", "gpu", "max_workers"};
--     a bare id (the old shape) serves both classes, so nothing changes until
--     the config names classes.
--   * executor_wake wakes only endpoints that serve the job's class.
--   * a worker that registers `meta.gpu` claims only jobs of that class (absent:
--     any, as every worker registered before this). Without the claim half, a
--     GPU worker woken for a render would take an ingest queued ahead of it and
--     the render would wait for its re-wake.
--
-- THE CLASSIFIER IS AN ALLOW-LIST OF CPU WORK; everything else needs the GPU.
-- A job wrongly on the GPU list costs a GPU wake, which is what every job cost
-- before; one wrongly on the CPU list lands a render on a machine with no GPU.
-- So the list names only work whose handler is ffmpeg, ffprobe, a provider's
-- HTTP API or the database (read off worker/handlers, plan_cli.KINDS agrees):
--   * cpu-lane asset_ingest, audio_slice, assemble_take, assemble_cut,
--     frame_extract, block_from_clip, clip_render, cue_sheet, speech_levels,
--     patch_splice, tl_render (render.py refuses a ComfyUI pass off the gpu
--     lane, so a cpu-lane render is ffmpeg only) and take_review (ASR and the
--     speaker check run on CPU; the picture judgment is a gpu-lane batch);
--   * api_generate on the api lane;
--   * tts on a hosted provider (elevenlabs, openai, fish, voxtral);
--   * embed;
--   * llm_task on a hosted model for tasks that only call that model and the
--     database: enhance_prompt, revise_block, redraw_panels, lore_update,
--     extract_lore.
-- On the GPU though they look otherwise: plan_storyboard (casts and measures
-- voices on Breeze/Qwen, reads reference sheets with the local VLM),
-- sequence_review (the VLM judges the joins), flf_prompt and vlm_query (the
-- VLM), tts / voice_design / voice_clone on a local engine, launch_render and
-- animatic_render (they synthesize the dialogue spine), anything on Ollama.
--
-- Rollback: scripts/wallet_testbed/rollback_20261211120000.sql.

create or replace function _executor_job_gpu(p_lane text, p_model text, p_kind text, p_payload jsonb)
returns boolean language sql immutable as $$
  select not (
       (p_lane = 'cpu' and p_kind in ('asset_ingest', 'audio_slice', 'assemble_take', 'assemble_cut',
          'frame_extract', 'block_from_clip', 'clip_render', 'cue_sheet', 'speech_levels', 'patch_splice',
          'tl_render', 'take_review'))
    or (p_lane = 'api' and p_kind = 'api_generate')
    or (p_kind = 'tts' and coalesce(p_payload->>'provider', '') in ('elevenlabs', 'openai', 'fish', 'voxtral'))
    or p_kind = 'embed'
    or (p_kind = 'llm_task'
        and coalesce(p_payload->>'task', '') in ('enhance_prompt', 'revise_block', 'redraw_panels',
                                                  'lore_update', 'extract_lore')
        and coalesce(p_model, '') not like 'ollama%'
        and coalesce(p_payload->>'backend', '') not like 'ollama%'))
$$;

-- A worker's meta says which class it takes (`gpu`: true/false); absent = any.
create or replace function _executor_class_fit(p_meta jsonb, p_gpu boolean) returns boolean
language sql immutable as $$
  select p_meta is null or jsonb_typeof(p_meta->'gpu') is distinct from 'boolean'
      or (p_meta->>'gpu')::boolean = p_gpu
$$;

create or replace function _executor_endpoints(c jsonb) returns text[]
language sql immutable as $$
  select case
    when jsonb_typeof(c->'endpoints') = 'array' and jsonb_array_length(c->'endpoints') > 0
      then array(select id from (
             select case jsonb_typeof(e) when 'object' then e->>'id' else e #>> '{}' end as id, n
               from jsonb_array_elements(c->'endpoints') with ordinality u(e, n)) s
            where coalesce(id, '') <> '' order by n)
    when coalesce(c->>'endpoint_id', '') <> '' then array[c->>'endpoint_id']
    else '{}'::text[] end
$$;

-- The endpoints that serve a job of this class, in preference order.
create or replace function _executor_endpoints_for(c jsonb, p_gpu boolean) returns text[]
language sql immutable as $$
  select case
    when jsonb_typeof(c->'endpoints') = 'array' and jsonb_array_length(c->'endpoints') > 0
      then array(select id from (
             select case jsonb_typeof(e) when 'object' then e->>'id' else e #>> '{}' end as id,
                    case when jsonb_typeof(e) = 'object' and jsonb_typeof(e->'gpu') = 'boolean'
                         then (e->>'gpu')::boolean end as gpu, n
               from jsonb_array_elements(c->'endpoints') with ordinality u(e, n)) s
            where coalesce(id, '') <> '' and (gpu is null or gpu = p_gpu) order by n)
    else _executor_endpoints(c) end
$$;

-- executor_claim (20261123120000) with one added line: the worker's class.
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
       and _executor_class_fit(w.meta, _executor_job_gpu(j.lane, j.model_id, j.kind, j.payload))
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

-- executor_wake (20261123140000) choosing among the endpoints that serve the
-- job's class: the warm-endpoint preference, the fail-over and the round are
-- all over that list. A class nothing serves is not woken (and is reported).
create or replace function executor_wake(p_job uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c jsonb := _executor_cfg('serverless'); eps text[] := _executor_endpoints(c);
        j record; v_key text; v_req bigint; v_target text; v_tried text[]; v_rid text; v_sticky text;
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
    select q.id, q.lane, q.model_id, q.kind, w.job_id is not null as woken, f.feps,
           w.tried, w.endpoint_id as last_endpoint, w.request_id as last_request
      from jobs q left join executor_wakes w on w.job_id = q.id
      cross join lateral (select _executor_endpoints_for(c,
             _executor_job_gpu(q.lane, q.model_id, q.kind, q.payload)) as feps) f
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
    if v_key is null then
      select decrypted_secret into v_key from vault.decrypted_secrets
       where name = coalesce(c->>'secret', 'runpod_api_key');
      if v_key is null then return jsonb_build_object('enabled', true, 'error', 'no_secret'); end if;
    end if;
    -- The endpoint of this class that still has a worker up: heartbeating now,
    -- or stopped within the idle window. (A row left 'active' by a worker that
    -- died does not count: no heartbeat.)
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
      else  -- every endpoint was tried and the round timed out: start over
        v_target := coalesce(v_sticky, j.feps[1]); v_tried := array[v_target];
      end if;
      -- Take back the request this one replaces. Best effort: the id is in
      -- pg_net's response row, which may be gone or not yet written.
      begin
        select (r.content::jsonb)->>'id' into v_rid from net._http_response r where r.id = j.last_request;
        if v_rid is not null and j.last_endpoint is not null then
          perform net.http_post(
            url := format('https://api.runpod.ai/v2/%s/cancel/%s', j.last_endpoint, v_rid),
            body := '{}'::jsonb,
            headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
            timeout_milliseconds := 10000);
        end if;
      exception when others then null;
      end;
    end if;
    v_req := net.http_post(
      url := format('https://api.runpod.ai/v2/%s/run', v_target),
      body := jsonb_build_object('input', jsonb_build_object(
        'wait', coalesce((c->>'wait_seconds')::int, 30), 'job', j.id)),
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
      timeout_milliseconds := 10000);
    insert into executor_wakes (job_id, endpoint_id, request_id, tried) values (j.id, v_target, v_req, v_tried)
    on conflict (job_id) do update set endpoint_id = excluded.endpoint_id, sent_at = now(),
      attempts = executor_wakes.attempts + 1, request_id = excluded.request_id, tried = excluded.tried;
    n_sent := n_sent + 1;
  end loop;
  return jsonb_build_object('enabled', true, 'sent', n_sent, 'failover', n_failover, 'live_instead', n_live);
end $$;

-- executor_serverless_check (20261123140000): the fleet sum is per endpoint
-- (an object may carry its own max_workers), and a class no endpoint serves
-- is named, because its jobs would never be woken.
create or replace function executor_serverless_check() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c jsonb := _executor_cfg('serverless'); eps text[] := _executor_endpoints(c);
        v_workers int := greatest(coalesce((c->>'max_workers')::int, 1), 1);
        v_fleet int := coalesce((_executor_cfg('fleet_max')->>coalesce(c->>'provider', 'runpod'))::int, 0);
        v_start int; out jsonb := '[]'::jsonb; v_has boolean;
begin
  if c is null or not coalesce((c->>'enabled')::boolean, false) then
    return jsonb_build_array('serverless is off');
  end if;
  if cardinality(eps) = 0 then out := out || jsonb_build_array('no endpoint is named (endpoints or endpoint_id)'); end if;
  begin
    select exists (select 1 from vault.secrets where name = coalesce(c->>'secret', 'runpod_api_key')) into v_has;
  exception when others then v_has := false;
  end;
  if not v_has then out := out || jsonb_build_array('the endpoint key is not in the vault (executor_secret_set)'); end if;
  if jsonb_typeof(c->'endpoints') = 'array' and jsonb_array_length(c->'endpoints') > 0 then
    select coalesce(sum(greatest(coalesce(case when jsonb_typeof(e) = 'object' then (e->>'max_workers')::int end,
                                          v_workers), 1)), 0)
      into v_start from jsonb_array_elements(c->'endpoints') e;
  else
    v_start := v_workers * greatest(cardinality(eps), 1);
  end if;
  -- During a fail-over every endpoint can hold workers at once.
  if v_fleet < v_start then
    out := out || jsonb_build_array(format(
      'fleet_max.%s is %s but the endpoints may start %s workers; the extra ones are refused at registration',
      coalesce(c->>'provider', 'runpod'), v_fleet, v_start));
  end if;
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

revoke all on function _executor_job_gpu(text, text, text, jsonb), _executor_class_fit(jsonb, boolean),
  _executor_endpoints_for(jsonb, boolean) from public, anon, authenticated;
