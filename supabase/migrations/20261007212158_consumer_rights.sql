-- Consumer-rights controls (2026-10-06, revised the same day before any live
-- apply). Primary sources, read 2026-10-06:
--   EU: Directive 2011/83/EU Art. 16(m), 16(a), 14(3)-(4), 13, 8(7)-(8), and the
--       new Art. 11a (withdrawal function) inserted by Directive (EU) 2023/2673,
--       applied by Member States from 19 June 2026.
--   California: Bus. & Prof. Code §17602 as amended by AB 2863 (Stats. 2024,
--       ch. 515), for contracts entered, amended or extended from 1 July 2025:
--       (a)(3) retainable acknowledgment, (a)(6) consent verification kept ≥3
--       years, (g)(2) fee-change notice 7–30 days ahead, (h) annual reminder.
--   Resend idempotency (resend.com/docs/dashboard/emails/idempotency-keys):
--       `Idempotency-Key`, kept 24 h; a repeat with the same payload returns the
--       original response without sending again.
--
-- Mechanics, not legal conclusions. WHICH markets these serve is a
-- billing-country list in `consumer_rights_config`. Nothing here moves money:
-- a refund is created by an admin through `billing-withdrawals` (Stripe,
-- idempotent per request) and is only marked REFUNDED when the Stripe
-- `charge.refunded` webhook confirms it and the wallet has reversed the credits.

create table if not exists consumer_rights_config (key text primary key, value jsonb not null);
insert into consumer_rights_config (key, value) values
  -- EEA Member States (EU 27 + IS, LI, NO). GB is deliberately absent: UK law
  -- has its own regime and is not researched here.
  ('withdrawal_countries', '["AT","BE","BG","HR","CY","CZ","DK","EE","FI","FR","DE","GR","HU","IE","IT","LV","LT","LU","MT","NL","PL","PT","RO","SK","SI","ES","SE","IS","LI","NO"]'),
  ('withdrawal_days', '14'),
  ('refund_due_days', '14'),
  -- Where operational alerts go (failed notices, withdrawal due dates). Null
  -- until the owner names an address; `notice_health()` reports regardless.
  ('ops_alert_email', 'null'),
  ('notice_max_attempts', '6')
on conflict (key) do nothing;
alter table consumer_rights_config enable row level security;
revoke all on table consumer_rights_config from public, anon, authenticated;

-- What the buyer agreed to, kept with the purchase (CA §17602(a)(6): ≥3 years
-- or 1 year after termination, whichever is longer — never deleted by code).
-- For a plan it also records the subscription and its START, which is the
-- contract anniversary the annual reminder is keyed on.
create table if not exists purchase_consents (
  payment_ref     text primary key,
  owner_id        uuid not null references auth.users(id) on delete restrict,
  sku             text not null,
  kind            text not null check (kind in ('plan','pack')),
  amount_paid     bigint,
  currency        text,
  buyer_country   text,
  policy_version  text,
  terms_accepted  boolean not null default false,
  recurring_accepted text,
  immediate_performance text,
  subscription_id text,
  subscription_started_at timestamptz,
  captured_at     timestamptz not null default now(),
  source          jsonb not null default '{}'::jsonb,
  check (kind = 'pack' or subscription_id is null or subscription_started_at is not null)
);
create index if not exists purchase_consents_subscription on purchase_consents (subscription_id) where subscription_id is not null;
alter table purchase_consents enable row level security;
drop policy if exists purchase_consents_own on purchase_consents;
create policy purchase_consents_own on purchase_consents for select to authenticated using (owner_id = auth.uid());
revoke insert, update, delete on purchase_consents from anon, authenticated;

-- One row per message the studio owes a customer (or, for `ops_alert`, an
-- operator). Lifecycle: pending -> sending (leased) -> accepted | pending
-- (retry) | failed. `accepted` means the provider ACCEPTED the message
-- (Resend returned an id), never that it was delivered or read.
create table if not exists customer_notices (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references auth.users(id) on delete cascade,
  kind        text not null check (kind in ('purchase_confirmation','withdrawal_receipt','withdrawal_decision',
                                            'fee_change','annual_reminder','ops_alert')),
  dedupe_key  text not null unique,
  to_email    text,
  data        jsonb not null default '{}'::jsonb,
  status      text not null default 'pending' check (status in ('pending','sending','accepted','failed','suppressed')),
  attempts    int not null default 0,
  last_error  text,
  not_before  timestamptz not null default now(),
  deadline_at timestamptz not null,  -- every producer sets it (no default: the local-schema generator cannot express an interval)
  claim_token uuid,
  claimed_until timestamptz,
  first_attempt_at timestamptz,
  provider_message_id text,
  provider_response jsonb,
  accepted_at timestamptz,
  escalated_at timestamptz,
  escalation  text,
  created_at  timestamptz not null default now()
);
create index if not exists customer_notices_due on customer_notices (not_before) where status in ('pending','sending');
alter table customer_notices enable row level security;
drop policy if exists customer_notices_own on customer_notices;
create policy customer_notices_own on customer_notices for select to authenticated
  using (owner_id = auth.uid() and kind <> 'ops_alert');
revoke insert, update, delete on customer_notices from anon, authenticated;

-- A withdrawal and its reimbursement, end to end. `refund_status`:
--   received -> assigned -> refund_requested -> refunded | partially_refunded
--   received/assigned -> declined (with a reason the customer is emailed)
-- REFUNDED is only ever set from the Stripe webhook, after the wallet reversed
-- the credits, never by the admin who asked for the refund.
create table if not exists withdrawal_requests (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null references auth.users(id) on delete restrict,
  payment_ref   text not null,
  sku           text,
  name          text not null check (length(btrim(name)) between 1 and 200),
  contact_email text not null check (contact_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  statement     jsonb not null,
  submitted_at  timestamptz not null default now(),
  refund_due_by timestamptz not null,
  refund_status text not null default 'received'
                check (refund_status in ('received','assigned','refund_requested','refunded','partially_refunded','declined')),
  assigned_to   uuid references auth.users(id) on delete set null,
  assigned_at   timestamptz,
  decision      text check (decision in ('full','proportional','decline')),
  decision_reason text,
  decided_by    uuid references auth.users(id) on delete set null,
  decided_at    timestamptz,
  refund_amount bigint check (refund_amount is null or refund_amount >= 0),
  stripe_refund_id text unique,
  refund_requested_at timestamptz,
  refunded_amount bigint,
  refunded_at   timestamptz,
  credits_reversed_micro bigint,
  last_event_id text,
  unique (owner_id, payment_ref)
);
alter table withdrawal_requests enable row level security;
drop policy if exists withdrawal_requests_own on withdrawal_requests;
create policy withdrawal_requests_own on withdrawal_requests for select to authenticated using (owner_id = auth.uid());
revoke insert, update, delete on withdrawal_requests from anon, authenticated;

-- A scheduled price change for a plan. The 7-day floor is CA §17602(g)(2)'s;
-- notices go out between 30 and 7 days before `effective_at`.
create table if not exists fee_changes (
  id            uuid primary key default gen_random_uuid(),
  sku           text not null,
  old_price_usd numeric not null,
  new_price_usd numeric not null,
  effective_at  timestamptz not null,
  created_at    timestamptz not null default now(),
  note          text,
  constraint fee_change_notice_window check (effective_at >= created_at + interval '7 days')
);
alter table fee_changes enable row level security;
revoke all on table fee_changes from public, anon, authenticated;

create or replace function _consumer_cfg(p_key text) returns jsonb
language sql stable security definer set search_path = public as $$
  select value from consumer_rights_config where key = p_key $$;

-- The number of whole contract years completed at p_now. Calendar arithmetic
-- (`interval '1 year'`), never 365 or 365.25 days: a start of 2024-02-29 has
-- anniversaries 2025-02-28, 2026-02-28, 2027-02-28, 2028-02-29.
create or replace function _contract_years(p_start timestamptz, p_now timestamptz) returns int
language sql immutable set search_path = public as $$
  select case when p_start is null or p_now < p_start then 0 else
    (select max(k) from generate_series(0, extract(year from age(p_now, p_start))::int + 1) k
      where p_start + make_interval(years => k) <= p_now) end $$;

-- Called by the billing webhook after `billing_process_event` commits.
-- Idempotent on payment_ref: Stripe retries, and so may the webhook.
create or replace function billing_record_purchase(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_owner uuid := (p->>'owner_id')::uuid; v_ref text := p->>'payment_ref'; v_email text;
begin
  if v_owner is null or coalesce(v_ref, '') = '' or p->>'sku' is null or p->>'kind' not in ('plan','pack')
     or (p->>'kind' = 'plan' and (coalesce(p->>'subscription_id', '') = '' or p->>'subscription_started_at' is null)) then
    raise exception 'purchase_record_incomplete' using errcode = '22023';
  end if;
  insert into purchase_consents (payment_ref, owner_id, sku, kind, amount_paid, currency, buyer_country,
      policy_version, terms_accepted, recurring_accepted, immediate_performance,
      subscription_id, subscription_started_at, source)
  values (v_ref, v_owner, p->>'sku', p->>'kind', nullif(p->>'amount_paid','')::bigint, p->>'currency',
      upper(nullif(p->>'buyer_country','')), p->'consent'->>'qamba_policy_version',
      coalesce(p->'consent'->>'qamba_terms_accepted', '') = 'true',
      p->'consent'->>'qamba_recurring_accepted', p->'consent'->>'qamba_immediate_performance',
      nullif(p->>'subscription_id',''), (p->>'subscription_started_at')::timestamptz,
      jsonb_build_object('event_id', p->>'event_id', 'consent', p->'consent'))
  on conflict (payment_ref) do nothing;
  select email into v_email from auth.users where id = v_owner;
  insert into customer_notices (owner_id, kind, dedupe_key, to_email, data, deadline_at)
  values (v_owner, 'purchase_confirmation', 'purchase:' || v_ref, v_email,
          jsonb_build_object('payment_ref', v_ref, 'sku', p->>'sku', 'kind', p->>'kind',
            'amount_paid', p->'amount_paid', 'currency', p->>'currency',
            'policy_version', p->'consent'->>'qamba_policy_version',
            'immediate_performance', p->'consent'->>'qamba_immediate_performance',
            'withdrawal_offered', coalesce(_consumer_cfg('withdrawal_countries') ? upper(coalesce(p->>'buyer_country','')), false)),
          now() + interval '1 day')
  on conflict (dedupe_key) do nothing;
  return jsonb_build_object('recorded', true);
end $$;

-- The caller's purchases that are still inside the withdrawal period, in a
-- market where the function is offered. A purchase with no recorded country
-- (bought before consents were captured) is offered too: when unsure, the
-- consumer keeps the right.
create or replace function withdrawal_candidates() returns table (
  payment_ref text, sku text, kind text, amount_paid bigint, credits_granted bigint,
  credits_remaining bigint, purchased_at timestamptz, withdraw_by timestamptz, already_submitted boolean)
language sql stable security definer set search_path = public as $$
  select bp.payment_ref, g.sku, case when g.source = 'pack' then 'pack' else 'plan' end,
         bp.amount_paid, g.amount_micro / 1000000, g.remaining_micro / 1000000, g.created_at,
         g.created_at + make_interval(days => (_consumer_cfg('withdrawal_days'))::text::int),
         exists (select 1 from withdrawal_requests w where w.owner_id = bp.owner_id and w.payment_ref = bp.payment_ref)
    from billing_payments bp
    join credit_grants g on g.id = bp.grant_id
    left join purchase_consents pc on pc.payment_ref = bp.payment_ref
   where bp.owner_id = auth.uid()
     and g.created_at > now() - make_interval(days => (_consumer_cfg('withdrawal_days'))::text::int)
     and (pc.buyer_country is null or _consumer_cfg('withdrawal_countries') ? pc.buyer_country)
   order by g.created_at desc
$$;

-- Art. 11a(2)-(4): the statement (name, the contract, where to send the
-- confirmation), submitted by the "confirm withdrawal" control; the
-- acknowledgement with its content and timestamp is returned at once and
-- queued for email (the durable medium). Operators are alerted on receipt.
create or replace function submit_withdrawal(p_payment_ref text, p_name text, p_email text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; r withdrawal_requests; v_notice customer_notices;
begin
  select * into c from withdrawal_candidates() where payment_ref = p_payment_ref;
  if not found then raise exception 'withdrawal_not_available' using errcode = 'P0001',
    hint = 'that purchase is not yours, is outside the withdrawal period, or is not in a market this applies to'; end if;
  insert into withdrawal_requests (owner_id, payment_ref, sku, name, contact_email, statement, refund_due_by)
  values (auth.uid(), p_payment_ref, c.sku, btrim(p_name), btrim(p_email),
          jsonb_build_object('name', btrim(p_name), 'contract', jsonb_build_object(
             'payment_ref', p_payment_ref, 'sku', c.sku, 'kind', c.kind, 'purchased_at', c.purchased_at,
             'amount_paid', c.amount_paid), 'confirmation_to', btrim(p_email),
           'statement', 'I withdraw from my contract for this purchase.'),
          now() + make_interval(days => (_consumer_cfg('refund_due_days'))::text::int))
  on conflict (owner_id, payment_ref) do nothing
  returning * into r;
  if r.id is null then
    select * into r from withdrawal_requests where owner_id = auth.uid() and payment_ref = p_payment_ref;
  end if;
  insert into customer_notices (owner_id, kind, dedupe_key, to_email, data, deadline_at)
  values (auth.uid(), 'withdrawal_receipt', 'withdrawal:' || r.id, r.contact_email,
          jsonb_build_object('request_id', r.id, 'statement', r.statement, 'submitted_at', r.submitted_at),
          now() + interval '1 day')
  on conflict (dedupe_key) do nothing;
  select * into v_notice from customer_notices where dedupe_key = 'withdrawal:' || r.id;
  perform _ops_alert('withdrawal:' || r.id || ':received', 'withdrawal received',
    jsonb_build_object('request_id', r.id, 'refund_due_by', r.refund_due_by, 'payment_ref', r.payment_ref));
  return jsonb_build_object('id', r.id, 'submitted_at', r.submitted_at, 'statement', r.statement,
                            'refund_due_by', r.refund_due_by, 'refund_status', r.refund_status,
                            'notice', jsonb_build_object('id', v_notice.id, 'status', v_notice.status));
end $$;

-- An operator alert, addressed to the configured ops mailbox and owned by the
-- first admin (the row needs an owner; it is never shown to a customer).
-- Without an address the alert is still recorded, as `suppressed`, so
-- `notice_health()` can report it.
create or replace function _ops_alert(p_key text, p_subject text, p_data jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare v_admin uuid; v_to text := _consumer_cfg('ops_alert_email') #>> '{}';
begin
  select id into v_admin from profiles where role = 'admin' order by id limit 1;
  if v_admin is null then return; end if;
  insert into customer_notices (owner_id, kind, dedupe_key, to_email, data, status, deadline_at)
  values (v_admin, 'ops_alert', 'ops:' || p_key, nullif(v_to, ''),
          p_data || jsonb_build_object('subject', p_subject),
          case when nullif(v_to, '') is null then 'suppressed' else 'pending' end,
          now() + interval '1 hour')
  on conflict (dedupe_key) do nothing;
end $$;

-- ---- sending: lease, record, retry, escalate --------------------------------

-- Atomically lease up to p_limit due notices. `for update skip locked` means a
-- scheduler run and a customer-triggered flush running at the same moment get
-- DISJOINT rows. A lease that expired (the sender died, or recording its
-- result failed) is reclaimed and resent with the SAME idempotency key, so the
-- provider returns the original message instead of sending a second one —
-- but only inside the provider's 24 h key window: an outcome still unknown
-- after 23 h is escalated for a person, never resent.
create or replace function claim_customer_notices(p_owner uuid default null, p_limit int default 50,
    p_lease_seconds int default 120) returns setof customer_notices
language plpgsql security definer set search_path = public as $$
begin
  update customer_notices set status = 'failed', escalated_at = now(), claim_token = null,
         escalation = 'outcome_unknown_after_idempotency_window',
         last_error = coalesce(last_error, 'a send may have been accepted but was never recorded')
   where status = 'sending' and claimed_until < now() and first_attempt_at < now() - interval '23 hours'
     and (p_owner is null or owner_id = p_owner);
  return query
  update customer_notices n
     set status = 'sending', claim_token = gen_random_uuid(),
         claimed_until = now() + make_interval(secs => greatest(30, p_lease_seconds)),
         attempts = n.attempts + 1, first_attempt_at = coalesce(n.first_attempt_at, now())
   where n.id in (select id from customer_notices
                   where ((status = 'pending' and not_before <= now()) or (status = 'sending' and claimed_until < now()))
                     and (p_owner is null or owner_id = p_owner)
                   order by not_before, created_at
                   for update skip locked
                   limit greatest(1, least(p_limit, 200)))
  returning n.*;
end $$;

-- Record a send's outcome. Only the holder of the current lease can record it
-- (a reclaimed row has a new token), so two senders can never both write.
--   accepted: the provider took it (its id and response are kept).
--   retry:    transient failure; back off 5 min x 2^(attempts-1), capped at 6 h.
--   failed:   permanent (or out of attempts); escalated for a person.
create or replace function complete_customer_notice(p_id uuid, p_token uuid, p_outcome text,
    p_provider_id text default null, p_response jsonb default null, p_error text default null) returns text
language plpgsql security definer set search_path = public as $$
declare n customer_notices; v_max int := coalesce((_consumer_cfg('notice_max_attempts') #>> '{}')::int, 6);
begin
  select * into n from customer_notices where id = p_id for update;
  if not found or n.status <> 'sending' or n.claim_token is distinct from p_token then
    return 'stale_claim';
  end if;
  if p_outcome = 'accepted' then
    update customer_notices set status = 'accepted', accepted_at = now(), provider_message_id = p_provider_id,
           provider_response = p_response, claim_token = null, claimed_until = null, last_error = null
     where id = p_id;
  elsif p_outcome = 'retry' and n.attempts < v_max then
    update customer_notices set status = 'pending', claim_token = null, claimed_until = null,
           last_error = left(p_error, 300),
           not_before = now() + least(interval '6 hours', interval '5 minutes' * power(2, greatest(0, n.attempts - 1)))
     where id = p_id;
  elsif p_outcome in ('retry', 'failed') then
    update customer_notices set status = 'failed', claim_token = null, claimed_until = null,
           last_error = left(p_error, 300), escalated_at = now(),
           escalation = case when p_outcome = 'retry' then 'attempts_exhausted' else 'permanent_failure' end
     where id = p_id;
    if n.kind <> 'ops_alert' then
      perform _ops_alert('notice:' || n.id || ':failed', 'customer notice failed',
        jsonb_build_object('notice_id', n.id, 'kind', n.kind, 'error', left(p_error, 300)));
    end if;
  else
    raise exception 'bad_outcome' using errcode = '22023';
  end if;
  return 'recorded';
end $$;

-- What an operator needs to know, in one call (scheduler log + admins).
create or replace function notice_health(p_now timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not _wallet_admin(auth.uid()) then
    raise exception 'admin_only' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'pending', (select count(*) from customer_notices where status = 'pending' and kind <> 'ops_alert'),
    'sending', (select count(*) from customer_notices where status = 'sending'),
    'failed', (select count(*) from customer_notices where status = 'failed' and kind <> 'ops_alert'),
    'overdue', (select count(*) from customer_notices where status in ('pending','sending') and deadline_at < p_now and kind <> 'ops_alert'),
    'oldest_pending_minutes', (select floor(extract(epoch from p_now - min(created_at)) / 60) from customer_notices
                                where status in ('pending','sending') and kind <> 'ops_alert'),
    'ops_alerts_suppressed', (select count(*) from customer_notices where kind = 'ops_alert' and status = 'suppressed'),
    'withdrawals_open', (select count(*) from withdrawal_requests where refund_status not in ('refunded','partially_refunded','declined')),
    'withdrawals_overdue', (select count(*) from withdrawal_requests
                             where refund_status not in ('refunded','partially_refunded','declined') and refund_due_by < p_now),
    'withdrawals_due_72h', (select count(*) from withdrawal_requests
                             where refund_status not in ('refunded','partially_refunded','declined')
                               and refund_due_by between p_now and p_now + interval '72 hours'));
end $$;

-- ---- producers ---------------------------------------------------------------

-- Due notices and alerts; the sender delivers them. Service role only.
create or replace function queue_billing_notices(p_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = public as $$
declare n_fee int := 0; n_annual int := 0; n_overdue int := 0; w record;
begin
  -- CA §17602(g)(2): 7–30 days before a fee change, to every live subscriber of the SKU.
  insert into customer_notices (owner_id, kind, dedupe_key, to_email, data, deadline_at)
  select ba.owner_id, 'fee_change', 'fee:' || fc.id || ':' || ba.owner_id, u.email,
         jsonb_build_object('sku', fc.sku, 'old_price_usd', fc.old_price_usd, 'new_price_usd', fc.new_price_usd,
                            'effective_at', fc.effective_at),
         fc.effective_at - interval '7 days'
    from fee_changes fc
    join billing_accounts ba on ba.subscription_sku = fc.sku and ba.status in ('active','trialing','past_due')
    join auth.users u on u.id = ba.owner_id
   where p_now between fc.effective_at - interval '30 days' and fc.effective_at - interval '7 days'
  on conflict (dedupe_key) do nothing;
  get diagnostics n_fee = row_count;

  -- CA §17602(h): once per CONTRACT year, keyed on the subscription's own start
  -- (recorded from its first invoice) and the number of whole years completed.
  -- A plan change keeps the subscription, so it keeps the anniversary; a new
  -- subscription after cancelling starts its own. Re-running is a no-op.
  insert into customer_notices (owner_id, kind, dedupe_key, to_email, data, deadline_at)
  select ba.owner_id, 'annual_reminder',
         'annual:' || pc.subscription_id || ':' || _contract_years(pc.subscription_started_at, p_now),
         u.email,
         jsonb_build_object('sku', ba.subscription_sku, 'renews_at', ba.current_period_end,
                            'contract_year', _contract_years(pc.subscription_started_at, p_now),
                            'anniversary', pc.subscription_started_at
                              + make_interval(years => _contract_years(pc.subscription_started_at, p_now))),
         pc.subscription_started_at + make_interval(years => _contract_years(pc.subscription_started_at, p_now))
           + interval '14 days'
    from purchase_consents pc
    join billing_accounts ba on ba.stripe_subscription_id = pc.subscription_id and ba.owner_id = pc.owner_id
    join auth.users u on u.id = ba.owner_id
   where pc.kind = 'plan' and pc.subscription_id is not null
     and ba.status in ('active','trialing','past_due') and not ba.cancel_at_period_end
     and _contract_years(pc.subscription_started_at, p_now) >= 1
  on conflict (dedupe_key) do nothing;
  get diagnostics n_annual = row_count;

  -- Withdrawal due dates (Art. 13: reimburse within 14 days).
  for w in select * from withdrawal_requests
            where refund_status not in ('refunded','partially_refunded','declined') loop
    if w.refund_due_by < p_now then
      perform _ops_alert('withdrawal:' || w.id || ':overdue', 'withdrawal refund OVERDUE',
        jsonb_build_object('request_id', w.id, 'refund_due_by', w.refund_due_by, 'status', w.refund_status));
      n_overdue := n_overdue + 1;
    elsif w.refund_due_by < p_now + interval '72 hours' then
      perform _ops_alert('withdrawal:' || w.id || ':due72h', 'withdrawal refund due within 72 hours',
        jsonb_build_object('request_id', w.id, 'refund_due_by', w.refund_due_by, 'status', w.refund_status));
    end if;
  end loop;
  return jsonb_build_object('fee_change', n_fee, 'annual_reminder', n_annual, 'withdrawals_overdue', n_overdue);
end $$;

-- ---- the withdrawal refund workflow (admins) ---------------------------------

create or replace function _require_admin() returns uuid
language plpgsql stable security definer set search_path = public as $$
begin
  if not _wallet_admin(auth.uid()) then raise exception 'admin_only' using errcode = '42501'; end if;
  return auth.uid();
end $$;

create or replace function withdrawal_admin_queue() returns setof withdrawal_requests
language plpgsql stable security definer set search_path = public as $$
begin
  perform _require_admin();
  return query select * from withdrawal_requests
    order by (refund_status in ('refunded','partially_refunded','declined')), refund_due_by;
end $$;

-- Who is accountable for a request. Reassigning is allowed until it is final.
create or replace function assign_withdrawal(p_id uuid, p_assignee uuid default null) returns withdrawal_requests
language plpgsql security definer set search_path = public as $$
declare v_admin uuid := _require_admin(); r withdrawal_requests;
begin
  if not _wallet_admin(coalesce(p_assignee, v_admin)) then raise exception 'assignee_not_admin' using errcode = '22023'; end if;
  update withdrawal_requests set assigned_to = coalesce(p_assignee, v_admin), assigned_at = now(),
         refund_status = case when refund_status = 'received' then 'assigned' else refund_status end
   where id = p_id and refund_status in ('received','assigned')
  returning * into r;
  if r.id is null then raise exception 'withdrawal_not_assignable' using errcode = '22023'; end if;
  return r;
end $$;

-- The decision, with the amount the refund will carry (minor units, never more
-- than was paid) or the reason it is declined, which the customer is emailed.
create or replace function decide_withdrawal(p_id uuid, p_decision text, p_amount bigint default null,
    p_reason text default null) returns withdrawal_requests
language plpgsql security definer set search_path = public as $$
declare v_admin uuid := _require_admin(); r withdrawal_requests; v_paid bigint;
begin
  select * into r from withdrawal_requests where id = p_id for update;
  if not found or r.refund_status not in ('received','assigned') then
    raise exception 'withdrawal_not_decidable' using errcode = '22023';
  end if;
  select amount_paid into v_paid from billing_payments where payment_ref = r.payment_ref;
  if p_decision = 'decline' then
    if coalesce(btrim(p_reason), '') = '' then raise exception 'reason_required' using errcode = '22023'; end if;
    update withdrawal_requests set decision = 'decline', decision_reason = btrim(p_reason), decided_by = v_admin,
           decided_at = now(), refund_status = 'declined', assigned_to = coalesce(assigned_to, v_admin),
           assigned_at = coalesce(assigned_at, now())
     where id = p_id returning * into r;
    insert into customer_notices (owner_id, kind, dedupe_key, to_email, data, deadline_at)
    values (r.owner_id, 'withdrawal_decision', 'withdrawal-decision:' || r.id, r.contact_email,
            jsonb_build_object('request_id', r.id, 'decision', 'decline', 'reason', r.decision_reason,
                               'statement', r.statement), now() + interval '1 day')
    on conflict (dedupe_key) do nothing;
  elsif p_decision in ('full','proportional') then
    if p_amount is null or p_amount <= 0 or (v_paid is not null and p_amount > v_paid) then
      raise exception 'refund_amount_invalid' using errcode = '22023';
    end if;
    if p_decision = 'full' and v_paid is not null and p_amount <> v_paid then
      raise exception 'full_refund_must_equal_amount_paid' using errcode = '22023';
    end if;
    update withdrawal_requests set decision = p_decision, decision_reason = nullif(btrim(p_reason), ''),
           decided_by = v_admin, decided_at = now(), refund_amount = p_amount,
           assigned_to = coalesce(assigned_to, v_admin), assigned_at = coalesce(assigned_at, now()),
           refund_status = 'assigned'
     where id = p_id returning * into r;
  else
    raise exception 'bad_decision' using errcode = '22023';
  end if;
  return r;
end $$;

-- billing-withdrawals calls this after Stripe ACCEPTED the refund request
-- (created with idempotency key `withdrawal:<id>`). Replaying the same refund
-- id is a no-op; a different one for the same request is refused.
create or replace function withdrawal_refund_started(p_id uuid, p_refund_id text, p_amount bigint) returns withdrawal_requests
language plpgsql security definer set search_path = public as $$
declare r withdrawal_requests;
begin
  select * into r from withdrawal_requests where id = p_id for update;
  if not found then raise exception 'withdrawal_not_found' using errcode = '22023'; end if;
  if r.stripe_refund_id is not null then
    if r.stripe_refund_id = p_refund_id then return r; end if;
    raise exception 'refund_already_requested' using errcode = '22023';
  end if;
  if r.decision not in ('full','proportional') or r.refund_amount is distinct from p_amount then
    raise exception 'refund_not_decided' using errcode = '22023';
  end if;
  update withdrawal_requests set stripe_refund_id = p_refund_id, refund_requested_at = now(),
         refund_status = case when refund_status in ('refunded','partially_refunded') then refund_status
                              else 'refund_requested' end
   where id = p_id returning * into r;
  return r;
end $$;

-- The Stripe webhook, AFTER billing_process_event has applied the reversal:
-- links the confirmed refund to the withdrawal and records what the wallet
-- reversed. Replaying the same event is a no-op; a refund made from the Stripe
-- dashboard (no request through the studio) is linked too, so nothing is lost.
create or replace function withdrawal_refund_settled(p_payment_ref text, p_refunded bigint,
    p_refund_ids text[], p_event_id text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r withdrawal_requests; v_rev bigint; v_target bigint;
begin
  select * into r from withdrawal_requests where payment_ref = p_payment_ref for update;
  if not found then return jsonb_build_object('linked', false); end if;
  if r.last_event_id = p_event_id then return jsonb_build_object('linked', true, 'replayed', true); end if;
  select revoked_micro, amount_paid into v_rev, v_target from billing_payments where payment_ref = p_payment_ref;
  update withdrawal_requests
     set refunded_amount = p_refunded, refunded_at = now(), credits_reversed_micro = v_rev,
         last_event_id = p_event_id,
         stripe_refund_id = coalesce(stripe_refund_id, p_refund_ids[array_length(p_refund_ids, 1)]),
         refund_status = case
           when r.refund_status = 'declined' then 'declined'
           when p_refunded >= coalesce(r.refund_amount, v_target) then 'refunded'
           else 'partially_refunded' end
   where id = r.id returning * into r;
  if r.refund_status = 'declined' then
    perform _ops_alert('withdrawal:' || r.id || ':refunded_after_decline', 'refund issued on a DECLINED withdrawal',
      jsonb_build_object('request_id', r.id, 'refunded', p_refunded));
  end if;
  return jsonb_build_object('linked', true, 'status', r.refund_status, 'credits_reversed_micro', v_rev);
end $$;

revoke all on function _consumer_cfg(text), _contract_years(timestamptz, timestamptz), billing_record_purchase(jsonb),
  queue_billing_notices(timestamptz), withdrawal_candidates(), submit_withdrawal(text, text, text),
  _ops_alert(text, text, jsonb), claim_customer_notices(uuid, int, int),
  complete_customer_notice(uuid, uuid, text, text, jsonb, text), notice_health(timestamptz),
  _require_admin(), withdrawal_admin_queue(), assign_withdrawal(uuid, uuid),
  decide_withdrawal(uuid, text, bigint, text), withdrawal_refund_started(uuid, text, bigint),
  withdrawal_refund_settled(text, bigint, text[], text) from public, anon, authenticated;
grant execute on function billing_record_purchase(jsonb), queue_billing_notices(timestamptz),
  claim_customer_notices(uuid, int, int), complete_customer_notice(uuid, uuid, text, text, jsonb, text),
  withdrawal_refund_started(uuid, text, bigint), withdrawal_refund_settled(text, bigint, text[], text)
  to service_role;
grant execute on function withdrawal_candidates(), submit_withdrawal(text, text, text) to authenticated, service_role;
grant execute on function notice_health(timestamptz), withdrawal_admin_queue(), assign_withdrawal(uuid, uuid),
  decide_withdrawal(uuid, text, bigint, text) to authenticated, service_role;
