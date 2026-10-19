-- COSTU-30: durable, serialized next-cycle changes. An uncertain provider result
-- retains its request; only a retry with the same identity can recover it.
create table billing_plan_changes (
 owner_id uuid not null references auth.users(id) on delete cascade,
 request_id uuid not null,
 sku text not null references billing_skus(sku),
 subscription_id text not null,
 schedule_id text,
 status text not null default 'working' check(status in ('working','done')),
 result jsonb,
 created_at timestamptz not null default now(),
 primary key(owner_id,request_id)
);
create unique index billing_plan_change_one_working on billing_plan_changes(owner_id) where status='working';
alter table billing_plan_changes enable row level security;
revoke all on billing_plan_changes from anon,authenticated;
grant all on billing_plan_changes to service_role;

create or replace function billing_claim_plan_change(p_owner uuid,p_request uuid,p_sku text,p_subscription text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare a billing_accounts; c billing_plan_changes;
begin
 a:=_wallet_account(p_owner);
 select * into c from billing_plan_changes where owner_id=p_owner and request_id=p_request;
 if found then
  if c.sku<>p_sku or c.subscription_id<>p_subscription then raise exception 'request_identity_changed'; end if;
  return jsonb_build_object('claimed',true,'resuming',true,'schedule_id',c.schedule_id,'result',c.result);
 end if;
 if a.stripe_subscription_id is distinct from p_subscription or a.status<>'active'
   or not exists(select 1 from billing_skus where sku=p_sku and kind='plan' and status<>'retired')
   then raise exception 'subscription_change_unavailable'; end if;
 if exists(select 1 from billing_plan_changes where owner_id=p_owner and status='working') then
  return jsonb_build_object('claimed',false);
 end if;
 insert into billing_plan_changes(owner_id,request_id,sku,subscription_id) values(p_owner,p_request,p_sku,p_subscription);
 return jsonb_build_object('claimed',true,'resuming',false);
end $$;

create or replace function billing_bind_plan_schedule(p_owner uuid,p_request uuid,p_schedule text) returns void
language plpgsql security definer set search_path=public as $$
declare c billing_plan_changes;
begin
 perform _wallet_account(p_owner);
 select * into strict c from billing_plan_changes where owner_id=p_owner and request_id=p_request for update;
 if c.status<>'working' or (c.schedule_id is not null and c.schedule_id<>p_schedule) then raise exception 'schedule_identity_changed'; end if;
 update billing_plan_changes set schedule_id=p_schedule where owner_id=p_owner and request_id=p_request;
end $$;

create or replace function billing_finish_plan_change(p_owner uuid,p_request uuid,p_schedule text,p_result jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare a billing_accounts; c billing_plan_changes; s billing_skus;
begin
 a:=_wallet_account(p_owner);
 select * into strict c from billing_plan_changes where owner_id=p_owner and request_id=p_request for update;
 if c.status='done' then return c.result; end if;
 if c.schedule_id is distinct from p_schedule or a.stripe_subscription_id is distinct from c.subscription_id
   or a.current_period_end is distinct from (p_result->>'effective_at')::timestamptz then raise exception 'subscription_period_changed'; end if;
 select * into strict s from billing_skus where sku=c.sku and kind='plan';
 update billing_accounts set
  pending_plan=case when subscription_sku<>c.sku then s.plan end,
  pending_level=case when subscription_sku<>c.sku then s.credit_level end,
  pending_effective_at=case when subscription_sku<>c.sku then (p_result->>'effective_at')::timestamptz end,
  updated_at=now() where owner_id=p_owner;
 update billing_plan_changes set status='done',result=p_result where owner_id=p_owner and request_id=p_request;
 return p_result;
end $$;
revoke all on function billing_claim_plan_change(uuid,uuid,text,text),billing_bind_plan_schedule(uuid,uuid,text),billing_finish_plan_change(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function billing_claim_plan_change(uuid,uuid,text,text),billing_bind_plan_schedule(uuid,uuid,text),billing_finish_plan_change(uuid,uuid,text,jsonb) to service_role;
