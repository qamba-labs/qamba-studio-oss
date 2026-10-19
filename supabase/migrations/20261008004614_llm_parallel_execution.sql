-- COSTU-28/35: let production cloud chat run more than one call at a time.
--
-- wallet_begin_llm (20260929210000) admits ONE running LLM call across every
-- customer: it was written to serialize the $5 acceptance budget, and in
-- production it would answer `provider_busy` to the second person who talks to
-- the Director while anyone else's call is in flight (up to 3 minutes), with
-- their included allowance already reserved. The single-flight lock is now a
-- parameter. The default keeps today's behaviour exactly, so the deployed edge
-- (which passes two arguments) is unchanged until it opts out; the edge passes
-- p_serialize => false only in production mode, where cloudAdmission's daily,
-- per-payer and balance-floor caps bound supplier spend instead.
--
-- Rollback: scripts/wallet_testbed/rollback_20261008004614.sql.
drop function if exists wallet_begin_llm(uuid,uuid);
create or replace function wallet_begin_llm(p_reservation uuid,p_actor uuid,p_serialize boolean default true)
returns jsonb language plpgsql security definer set search_path=public as $$
declare r credit_reservations; c credit_charges;
begin
  select * into r from credit_reservations where id=p_reservation;
  if not found or r.kind<>'llm' or r.actor_id is distinct from p_actor or p_actor is null then
    raise exception 'llm_receipt_not_found' using errcode='42501'; end if;
  perform _wallet_llm_scope(p_actor,r.project_id); perform _wallet_account(r.owner_id);
  select * into r from credit_reservations where id=p_reservation for update;
  select * into c from credit_charges where reservation_id=r.id for update;
  if c.execution_started_at is not null or r.status<>'held' then
    return jsonb_build_object('authorized',false,'state',r.meta->>'execution_state','result',c.execution_result);
  end if;
  if r.expires_at<=now() then perform _wallet_try_close(r.id);
    return jsonb_build_object('authorized',false,'state','expired'); end if;
  if coalesce(p_serialize,true) then
    -- Acceptance: concurrent fresh balance checks must not each spend the same
    -- last part of the isolated acceptance budget.
    perform pg_advisory_xact_lock(hashtextextended('studio-atlas-cloud-budget',0));
    if exists(select 1 from credit_reservations where kind='llm' and id<>r.id and status='held'
      and meta->>'execution_state'='running' and expires_at>now()) then
      return jsonb_build_object('authorized',false,'state','provider_busy'); end if;
  end if;
  update credit_charges set execution_started_at=now() where id=c.id;
  update credit_reservations set meta=meta||jsonb_build_object('execution_state','running'),
    expires_at=now()+interval '3 minutes' where id=r.id;
  return jsonb_build_object('authorized',true);
end $$;
revoke all on function wallet_begin_llm(uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function wallet_begin_llm(uuid,uuid,boolean) to service_role;
