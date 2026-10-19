-- COSTU-30: atomic verified-event application and cumulative payment reversals.
create table billing_stripe_events (
  id text primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  event_type text not null,
  applied_at timestamptz not null default now()
);
create table billing_payments (
  payment_ref text primary key,
  payment_intent text unique,
  owner_id uuid not null references auth.users(id) on delete cascade,
  grant_id uuid references credit_grants(id),
  amount_paid bigint not null check(amount_paid>=0),
  revoked_micro bigint not null default 0 check(revoked_micro>=0)
);
alter table billing_stripe_events enable row level security;
alter table billing_payments enable row level security;
revoke all on billing_stripe_events,billing_payments from anon,authenticated;
grant all on billing_stripe_events,billing_payments to service_role;

create or replace function billing_process_event(p_event jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare u uuid:=(p_event->>'owner_id')::uuid; g jsonb:=p_event->'grant';
  s billing_skus; grant_id uuid; payment billing_payments; original credit_grants;
  target bigint; delta bigint; reversal jsonb:=p_event->'reversal';
begin
  perform _wallet_account(u); -- account lock serializes event application
  if exists(select 1 from billing_stripe_events where id=p_event->>'id') then
    return jsonb_build_object('replayed',true);
  end if;
  if coalesce((p_event->>'livemode')::boolean,true) then raise exception 'sandbox_only'; end if;
  if p_event->'subscription' is not null then
    perform billing_apply_subscription(u,p_event->'subscription');
  end if;
  if g is not null then
    select * into strict s from billing_skus where sku=g->>'sku';
    if s.stripe_price_id is distinct from g->>'price_id' then raise exception 'price_mapping_mismatch'; end if;
    -- An old invoice delivered after a renewal must not expire the new grant.
    if s.kind='plan' and exists(select 1 from credit_grants where owner_id=u and source='subscription'
       and period_end>(g->>'period_end')::timestamptz) then
      grant_id:=null; -- old period was never granted; cannot roll into the current period
    else
    grant_id:=wallet_grant(u,case when s.kind='pack' then 'pack' else 'subscription' end,s.sku,
      s.credits::bigint*1000000,case when s.kind='plan' then (g->>'period_end')::timestamptz end,
      g->>'payment_ref',(g->>'period_start')::timestamptz,(g->>'period_end')::timestamptz,'Stripe sandbox verified payment');
    end if;
    insert into billing_payments(payment_ref,payment_intent,owner_id,grant_id,amount_paid)
      values(g->>'payment_ref',g->>'payment_intent',u,grant_id,(g->>'amount_paid')::bigint)
      on conflict(payment_ref) do nothing;
  end if;
  if reversal is not null then
    select * into strict payment from billing_payments where payment_ref=reversal->>'payment_ref' and owner_id=u for update;
    if payment.grant_id is not null then
    select * into strict original from credit_grants where id=payment.grant_id;
    target:=least(original.amount_micro,greatest(0,(reversal->>'target_micro')::bigint));
    delta:=target-payment.revoked_micro;
    if delta>0 then
      perform wallet_revoke_grant(original.source,original.external_ref,delta,'stripe-reversal:'||(p_event->>'id'));
    elsif delta<0 then
      perform wallet_grant(u,'adjustment',original.sku,-delta,original.expires_at,'stripe-restoration:'||(p_event->>'id'),null,null,'Stripe dispute won: credits restored');
    end if;
    update billing_payments set revoked_micro=target where payment_ref=payment.payment_ref;
    end if;
  end if;
  insert into billing_stripe_events(id,owner_id,event_type) values(p_event->>'id',u,p_event->>'type');
  return jsonb_build_object('applied',true);
end $$;
revoke all on function billing_process_event(jsonb) from public,anon,authenticated;
grant execute on function billing_process_event(jsonb) to service_role;
