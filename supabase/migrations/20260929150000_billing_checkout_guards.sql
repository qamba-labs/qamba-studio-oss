-- COSTU-30: bounded failed-payment grace and one open plan Checkout per owner.
-- Additive correction: earlier wallet and event migrations are already live.
create or replace function _wallet_plan(p_owner uuid) returns text
language sql stable security definer set search_path = public as $$
  select coalesce((select case
    when status in ('active','trialing') and current_period_end + interval '3 days' > now() then plan
    when status = 'past_due' and current_period_start + interval '3 days' > now() then plan
    else 'free' end from billing_accounts where owner_id = p_owner), 'free')
$$;

create or replace function billing_apply_subscription(p_owner uuid, p_state jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  a billing_accounts;
  v_at timestamptz := coalesce((p_state->>'event_created')::timestamptz, now());
  v_status text := coalesce(p_state->>'status', 'none');
  v_plan text := coalesce(p_state->>'plan', 'free');
  v_live boolean;
  v_beta timestamptz;
begin
  a := _wallet_account(p_owner);
  if a.stripe_state_at is not null and v_at < a.stripe_state_at then
    return jsonb_build_object('applied', false, 'reason', 'stale event');
  end if;
  if v_plan not in ('free','pro','max') then v_plan := 'free'; end if;
  v_live := v_status in ('active','trialing','past_due');
  update billing_accounts set
    plan = case when v_live then v_plan else 'free' end,
    credit_level = case when v_live then _num(p_state->>'credit_level')::int end,
    status = case when v_status in ('none','active','trialing','past_due','canceled','incomplete',
                                    'incomplete_expired','unpaid','paused') then v_status else 'none' end,
    stripe_customer_id = coalesce(p_state->>'customer_id', stripe_customer_id),
    stripe_subscription_id = case when v_live or v_status in ('past_due','unpaid','paused','incomplete')
                                  then coalesce(p_state->>'subscription_id', stripe_subscription_id)
                                  else stripe_subscription_id end,
    subscription_sku = p_state->>'sku',
    current_period_start = (p_state->>'current_period_start')::timestamptz,
    current_period_end = (p_state->>'current_period_end')::timestamptz,
    cancel_at_period_end = coalesce(_jtrue(p_state->'cancel_at_period_end'), false),
    pending_plan = p_state->>'pending_plan',
    pending_level = _num(p_state->>'pending_level')::int,
    pending_effective_at = (p_state->>'pending_effective_at')::timestamptz,
    stripe_state_at = v_at,
    updated_at = now()
   where owner_id = p_owner;

  perform set_config('qamba.billing', '1', true);
  if not _wallet_admin(p_owner) then
    if v_live then
      update profiles set plan = case when v_plan = 'max' then 'max' else 'pro' end,
             plan_until = case when v_status = 'past_due'
               then coalesce((p_state->>'current_period_start')::timestamptz, now()) + interval '3 days'
               else (p_state->>'current_period_end')::timestamptz + interval '3 days' end,
             plan_source = 'stripe'
       where id = p_owner;
    else
      select beta_pro_until into v_beta from app_config where id;
      update profiles set
             plan = case when v_beta is not null and v_beta > now() then 'pro' else 'free' end,
             plan_until = case when v_beta is not null and v_beta > now() then v_beta end,
             plan_source = case when v_beta is not null and v_beta > now() then 'beta' else 'stripe' end
       where id = p_owner and plan_source = 'stripe';
    end if;
  end if;
  perform set_config('qamba.billing', '', true);
  return jsonb_build_object('applied', true, 'plan', case when v_live then v_plan else 'free' end);
end $$;


create table billing_checkout_locks (
 owner_id uuid primary key references auth.users(id) on delete cascade,
 request_id uuid not null,
 sku text not null references billing_skus(sku),
 expires_at timestamptz not null
);
alter table billing_checkout_locks enable row level security;
revoke all on billing_checkout_locks from anon, authenticated;
grant all on billing_checkout_locks to service_role;

create or replace function billing_claim_checkout(p_owner uuid, p_request uuid, p_sku text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare l billing_checkout_locks;
begin
 perform _wallet_account(p_owner);
 select * into l from billing_checkout_locks where owner_id = p_owner for update;
 if found and l.expires_at > now() then
   if l.request_id <> p_request or l.sku <> p_sku then
     return jsonb_build_object('claimed', false);
   end if;
   return jsonb_build_object('claimed', true, 'expires_at', extract(epoch from l.expires_at - interval '5 minutes')::bigint);
 end if;
 insert into billing_checkout_locks(owner_id,request_id,sku,expires_at)
 values(p_owner,p_request,p_sku,date_trunc('second', now()) + interval '36 minutes')
 on conflict(owner_id) do update set request_id=excluded.request_id,sku=excluded.sku,expires_at=excluded.expires_at
 returning * into l;
 return jsonb_build_object('claimed',true,'expires_at',extract(epoch from l.expires_at - interval '5 minutes')::bigint);
end $$;
revoke all on function billing_claim_checkout(uuid,uuid,text) from public, anon, authenticated;
grant execute on function billing_claim_checkout(uuid,uuid,text) to service_role;
