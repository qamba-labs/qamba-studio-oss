-- Serverless: a second data centre, and more than one worker (2026-11-23).
--
-- Measured the same day: 96 GB stock in ONE data centre vanished for 2.5-11
-- minutes at a time, and a network volume pins an endpoint to its data centre.
-- So `executor_config.serverless` may now name several endpoints, in order of
-- preference (`endpoints: ["a", "b"]`; the old single `endpoint_id` still
-- works), and executor_wake:
--   * sends a job's first wake to the endpoint that still has a warm worker
--     (a serverless worker seen within `idle_seconds`), else to the first;
--   * when the job is still queued `failover_seconds` later, CANCELS that
--     request and wakes the next endpoint. One live request per job: a request
--     left behind in a data centre with no stock starts a worker for nothing
--     when stock returns, and with a 5-minute idle window that is ~$0.40;
--   * after every endpoint was tried, starts over after `rewake_seconds`.
-- `executor_serverless_check()` names a configuration that cannot work (the
-- fleet limit below the workers the endpoints may start is the quiet one: the
-- second worker is refused at registration and its job simply waits).
--
-- Rollback: scripts/wallet_testbed/rollback_20261123140000.sql.

alter table executor_wakes add column if not exists tried text[] not null default '{}';

create or replace function _executor_endpoints(c jsonb) returns text[]
language sql immutable as $$
  select case
    when jsonb_typeof(c->'endpoints') = 'array' and jsonb_array_length(c->'endpoints') > 0
      then array(select e from jsonb_array_elements_text(c->'endpoints') e where e <> '')
    when coalesce(c->>'endpoint_id', '') <> '' then array[c->>'endpoint_id']
    else '{}'::text[] end
$$;

create or replace function _executor_serverless(p_lane text, p_model text, p_kind text) returns jsonb
language sql stable security definer set search_path = public as $$
  select c from (select _executor_cfg('serverless') c) s
   where coalesce((c->>'enabled')::boolean, false) and cardinality(_executor_endpoints(c)) > 0
     and coalesce(c->'lanes', '["gpu"]'::jsonb) ? p_lane
     and _executor_scope_fit(c, p_model, p_kind)
$$;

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
  -- The endpoint that still has a worker up: heartbeating now, or stopped within
  -- the endpoint's idle window. Its models are loaded; the others start cold.
  -- (A row left 'active' by a worker that died does not count: no heartbeat.)
  select meta->>'endpoint' into v_sticky from executor_workers
   where meta->>'serverless' = 'true' and meta->>'endpoint' = any (eps)
     and greatest(heartbeat_at, coalesce(stopped_at, heartbeat_at)) > now() - v_idle
   order by greatest(heartbeat_at, coalesce(stopped_at, heartbeat_at)) desc limit 1;
  for j in
    select q.id, q.lane, q.model_id, q.kind, w.job_id is not null as woken,
           w.tried, w.endpoint_id as last_endpoint, w.request_id as last_request,
           coalesce(w.sent_at < now() - v_rewake, false) as round_over
      from jobs q left join executor_wakes w on w.job_id = q.id
     where q.status = 'queued' and not q.cancel_requested and (p_job is null or q.id = p_job)
       and coalesce(c->'lanes', '["gpu"]'::jsonb) ? q.lane
       and _executor_scope_fit(c, q.model_id, q.kind)
       and not exists (select 1 from unnest(q.depends_on) d join jobs dj on dj.id = d where dj.status <> 'done')
       and (w.job_id is null
            or (w.sent_at < now() - v_failover and exists (select 1 from unnest(eps) e where e <> all (w.tried)))
            or (w.sent_at < now() - v_rewake and w.attempts < v_max))
     order by q.created_at limit 8
  loop
    if _executor_live_for(j.lane, j.model_id, j.kind) > 0 then n_live := n_live + 1; continue; end if;
    if v_key is null then
      select decrypted_secret into v_key from vault.decrypted_secrets
       where name = coalesce(c->>'secret', 'runpod_api_key');
      if v_key is null then return jsonb_build_object('enabled', true, 'error', 'no_secret'); end if;
    end if;
    if not j.woken then
      v_target := coalesce(v_sticky, eps[1]); v_tried := array[v_target];
    else
      select e into v_target from unnest(eps) with ordinality u(e, n) where e <> all (j.tried) order by n limit 1;
      if v_target is not null then
        v_tried := j.tried || v_target; n_failover := n_failover + 1;
      else  -- every endpoint was tried and the round timed out: start over
        v_target := coalesce(v_sticky, eps[1]); v_tried := array[v_target];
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

-- What is wrong with the serverless configuration, as sentences. Empty = fine.
create or replace function executor_serverless_check() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c jsonb := _executor_cfg('serverless'); eps text[] := _executor_endpoints(c);
        v_workers int := greatest(coalesce((c->>'max_workers')::int, 1), 1);
        v_fleet int := coalesce((_executor_cfg('fleet_max')->>coalesce(c->>'provider', 'runpod'))::int, 0);
        out jsonb := '[]'::jsonb; v_has boolean;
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
  -- During a fail-over both data centres can hold workers at once.
  if v_fleet < v_workers * greatest(cardinality(eps), 1) then
    out := out || jsonb_build_array(format(
      'fleet_max.%s is %s but the endpoints may start %s workers; the extra ones are refused at registration',
      coalesce(c->>'provider', 'runpod'), v_fleet, v_workers * greatest(cardinality(eps), 1)));
  end if;
  if jsonb_typeof(c->'models') is distinct from 'array' then
    out := out || jsonb_build_array('no model list: every model is admitted, including ones the volume may not hold');
  end if;
  return out;
end $$;

revoke all on function _executor_endpoints(jsonb), executor_serverless_check() from public, anon, authenticated;
grant execute on function executor_serverless_check() to service_role;
