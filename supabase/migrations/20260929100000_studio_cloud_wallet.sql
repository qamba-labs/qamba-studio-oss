-- Studio Cloud wallet: plans, credit grants, quote/reserve/settle/release
-- (COSTU-35, with the schema halves of COSTU-34 plans and COSTU-36 rate cards).
--
-- UNITS. 100 credits = $1 of posted generation value. Everything is stored as
-- integer MICRO-credits (1 credit = 1_000_000) so a token-metered LLM turn can
-- be settled exactly; quotes for generation round UP to whole credits.
--
-- THE CUSTOMER WALLET IS NOT cost_ledger. cost_ledger stays what it has always
-- been — what the STUDIO paid a supplier — and nothing here writes to it.
-- credit_ledger is what a CUSTOMER was charged. Keeping them apart is what
-- lets a margin be measured instead of assumed.
--
-- THE GATE IS IN THE DATABASE, on jobs, because a job is a row anyone signed
-- in can insert on a lane the pod claims (see CLAUDE.md "EVERYTHING BILLED TO
-- THE STUDIO IS ADMIN-ONLY"). jobs_wallet_gate prices every insert:
--   * admin-owned (or admin-driven) work is the studio's own and is exempt;
--   * lane 'local' is the member's own machine and is free, except a
--     studio-HOSTED image, which the `hosted` edge function pays for;
--   * a member's PAID job must arrive through enqueue_paid_jobs(), which quotes,
--     reserves and inserts in ONE transaction — a direct insert is refused, so
--     there is no path where work is queued and nothing is held for it;
--   * the pod's own follow-up inserts (a plan's sheets, an episode's blocks)
--     draw on the reservation of the job that made them, carried as
--     payload.reservation_id by worker/sb.py.
-- jobs_wallet_finalize settles a charge when its job is `done` and releases it
-- on `error` or `canceled` — the v1 policy is that a customer never pays for a
-- render that did not complete, whoever's fault it was.
--
-- PRICES ARE A DRAFT RATE CARD (status 'draft'). AGENTS.md: draft prices are
-- not approved prices. The card is versioned and every charge records the
-- version it was priced under; an approved card is a new version, not an edit.

-- ================================================================ columns ==
alter table profiles drop constraint if exists profiles_plan_check;
alter table profiles add constraint profiles_plan_check
  check (plan = any (array['free','pro','max','studio']));

-- A collaborator spends the OWNER's credits (the owner pays, cost_ledger's
-- actor_id says who clicked). That is a permission the owner grants, per share.
alter table project_shares add column if not exists can_spend boolean not null default false;

alter table jobs add column if not exists reservation_id uuid;
create index if not exists jobs_reservation_idx on jobs (reservation_id)
  where reservation_id is not null;

-- ================================================================= tables ==
create table if not exists rate_cards (
  version          text primary key,
  status           text not null default 'draft'
                   check (status in ('draft','active','retired')),
  effective_at     timestamptz not null default now(),
  credits_per_usd  numeric not null default 100 check (credits_per_usd > 0),
  -- retail >= supply / 0.40, i.e. at least 2.5x a supplier's price.
  supply_markup    numeric not null default 2.5 check (supply_markup >= 2.5),
  stale_after_days int not null default 120 check (stale_after_days > 0),
  note             text,
  created_at       timestamptz not null default now()
);

create table if not exists rate_card_items (
  version      text not null references rate_cards(version) on delete cascade,
  item_key     text not null,
  operation    text not null
               check (operation in ('video','image','audio','finishing','reasoning','free')),
  kinds        text[] not null default '{}',
  models       text[] not null default '{}',
  unit         text not null,
  credits      numeric check (credits is null or credits >= 0),
  formula      text not null default 'fixed' check (formula in ('fixed','supply','tokens')),
  trial_unit   text check (trial_unit in ('images','blocks')),
  allowance    text check (allowance in ('planning','qa_corrections','chat_standard')),
  -- 'pod' prices the studio's own GPUs, 'hosted' a supplier's API; a hosted
  -- model must never fall through to a pod catch-all, or the other way round.
  plane        text not null default 'any' check (plane in ('pod','hosted','any')),
  -- decides between two patterns that both match (minimax-h3* vs *turbo*):
  -- specificity by length alone prices a turbo pass as a full one.
  priority     int not null default 0,
  provenance   text not null default 'draft',
  source       text,
  verified_at  timestamptz,
  meta         jsonb not null default '{}'::jsonb,
  primary key (version, item_key)
);

create table if not exists billing_skus (
  sku              text primary key,
  kind             text not null check (kind in ('plan','pack')),
  plan             text check (plan in ('free','pro','max')),
  credit_level     int,
  credits          int not null default 0 check (credits >= 0),
  price_usd        numeric not null default 0 check (price_usd >= 0),
  "interval"       text check ("interval" in ('month','year')),
  status           text not null default 'draft' check (status in ('draft','active','retired')),
  stripe_product_id text,
  stripe_price_id  text unique,
  version          text,
  meta             jsonb not null default '{}'::jsonb,
  sort             int not null default 0,
  updated_at       timestamptz not null default now()
);

create table if not exists billing_accounts (
  owner_id              uuid primary key references auth.users(id) on delete cascade,
  plan                  text not null default 'free' check (plan in ('free','pro','max')),
  credit_level          int,
  status                text not null default 'none'
                        check (status in ('none','active','trialing','past_due','canceled',
                                          'incomplete','incomplete_expired','unpaid','paused')),
  stripe_customer_id    text unique,
  stripe_subscription_id text unique,
  subscription_sku      text,
  current_period_start  timestamptz,
  current_period_end    timestamptz,
  cancel_at_period_end  boolean not null default false,
  pending_plan          text,
  pending_level         int,
  pending_effective_at  timestamptz,
  stripe_state_at       timestamptz,
  trial_claimed_at      timestamptz,
  trial_images          int not null default 0 check (trial_images >= 0),
  trial_rerolls         int not null default 0 check (trial_rerolls >= 0),
  trial_blocks          int not null default 0 check (trial_blocks >= 0),
  auto_approve_micro    bigint not null default 500000000 check (auto_approve_micro >= 0),
  monthly_budget_micro  bigint check (monthly_budget_micro is null or monthly_budget_micro >= 0),
  auto_recharge         boolean not null default false,
  auto_recharge_sku     text,
  debt_micro            bigint not null default 0 check (debt_micro >= 0),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

-- One trial per PERSON, not per account row: keyed by a hash of the address,
-- so deleting an account and signing up again does not mint a second trial.
create table if not exists billing_trial_claims (
  email_sha   text primary key,
  owner_id    uuid,
  claimed_at  timestamptz not null default now()
);

create table if not exists credit_grants (
  id              uuid primary key default gen_random_uuid(),
  owner_id        uuid not null references auth.users(id) on delete cascade,
  source          text not null
                  check (source in ('subscription','pack','promo','trial','refund','adjustment')),
  sku             text,
  amount_micro    bigint not null check (amount_micro >= 0),
  remaining_micro bigint not null check (remaining_micro >= 0),
  expires_at      timestamptz,
  period_start    timestamptz,
  period_end      timestamptz,
  external_ref    text,
  status          text not null default 'active' check (status in ('active','expired','revoked')),
  note            text,
  created_by      uuid,
  created_at      timestamptz not null default now(),
  check (remaining_micro <= amount_micro)
);
create unique index if not exists credit_grants_ref_uniq
  on credit_grants (source, external_ref) where external_ref is not null;
create index if not exists credit_grants_owner_idx on credit_grants (owner_id, status, expires_at);

create table if not exists credit_reservations (
  id                uuid primary key default gen_random_uuid(),
  owner_id          uuid not null references auth.users(id) on delete cascade,
  actor_id          uuid,
  project_id        uuid,
  episode_id        uuid,
  kind              text not null default 'jobs' check (kind in ('jobs','llm','auto')),
  status            text not null default 'held' check (status in ('held','settled','released')),
  approved_micro    bigint,
  held_micro        bigint not null default 0 check (held_micro >= 0),
  pending_micro     bigint not null default 0 check (pending_micro >= 0),
  settled_micro     bigint not null default 0 check (settled_micro >= 0),
  released_micro    bigint not null default 0 check (released_micro >= 0),
  fanout_micro      bigint not null default 0 check (fanout_micro >= 0),
  idempotency_key   text,
  rate_card_version text,
  quote             jsonb,
  meta              jsonb not null default '{}'::jsonb,
  expires_at        timestamptz,
  created_at        timestamptz not null default now(),
  closed_at         timestamptz
);
create unique index if not exists credit_reservations_idem
  on credit_reservations (owner_id, idempotency_key) where idempotency_key is not null;
create index if not exists credit_reservations_open
  on credit_reservations (owner_id, status) where status = 'held';
create index if not exists credit_reservations_project on credit_reservations (project_id, created_at);

create table if not exists credit_reservation_allocations (
  id              bigserial primary key,
  reservation_id  uuid not null references credit_reservations(id) on delete cascade,
  grant_id        uuid not null references credit_grants(id) on delete cascade,
  owner_id        uuid not null,
  seq             int not null,
  held_micro      bigint not null check (held_micro >= 0),
  settled_micro   bigint not null default 0 check (settled_micro >= 0),
  released_micro  bigint not null default 0 check (released_micro >= 0),
  forfeited_micro bigint not null default 0 check (forfeited_micro >= 0),
  check (settled_micro + released_micro <= held_micro)
);
create index if not exists credit_alloc_res on credit_reservation_allocations (reservation_id, seq);

create table if not exists credit_charges (
  id                uuid primary key default gen_random_uuid(),
  job_id            uuid unique,
  reservation_id    uuid references credit_reservations(id) on delete set null,
  owner_id          uuid not null,
  actor_id          uuid,
  project_id        uuid,
  episode_id        uuid,
  kind              text,
  model             text,
  operation         text,
  item_key          text,
  units             numeric,
  unit              text,
  price_micro       bigint not null default 0 check (price_micro >= 0),
  funding           text not null default 'credits' check (funding in ('credits','trial','included')),
  trial_unit        text,
  allowance         text,
  status            text not null default 'pending' check (status in ('pending','settled','released')),
  settled_micro     bigint not null default 0 check (settled_micro >= 0),
  provenance        text,
  rate_card_version text,
  reason            text,
  created_at        timestamptz not null default now(),
  settled_at        timestamptz,
  execution_started_at timestamptz,
  execution_result jsonb
);
create index if not exists credit_charges_owner on credit_charges (owner_id, created_at);
create index if not exists credit_charges_project on credit_charges (project_id, created_at);
create index if not exists credit_charges_res on credit_charges (reservation_id);

create table if not exists credit_ledger (
  id                    bigserial primary key,
  owner_id              uuid not null,
  actor_id              uuid,
  project_id            uuid,
  entry                 text not null
                        check (entry in ('grant','reserve','settle','release','forfeit','expire',
                                         'revoke','debt','trial','included','adjustment')),
  delta_available_micro bigint not null default 0,
  delta_reserved_micro  bigint not null default 0,
  amount_micro          bigint not null default 0,
  grant_id              uuid,
  reservation_id        uuid,
  charge_id             uuid,
  job_id                uuid,
  source                text,
  note                  text,
  idempotency_key       text unique,
  created_at            timestamptz not null default now()
);
create index if not exists credit_ledger_owner on credit_ledger (owner_id, created_at desc);

create table if not exists billing_usage (
  owner_id uuid not null,
  period   date not null,
  key      text not null,
  used     int not null default 0 check (used >= 0),
  primary key (owner_id, period, key)
);

create table if not exists billing_events (
  id          text primary key,
  type        text not null,
  created     timestamptz,
  owner_id    uuid,
  status      text not null default 'received'
              check (status in ('received','applied','ignored','failed')),
  detail      jsonb,
  error       text,
  received_at timestamptz not null default now(),
  applied_at  timestamptz
);

create table if not exists credit_budgets (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid not null references projects(id) on delete cascade,
  episode_id  uuid references episodes(id) on delete cascade,
  limit_micro bigint not null check (limit_micro >= 0),
  set_by      uuid,
  updated_at  timestamptz not null default now()
);
create unique index if not exists credit_budgets_scope
  on credit_budgets (project_id, coalesce(episode_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- =================================================================== RLS ==
alter table rate_cards                     enable row level security;
alter table rate_card_items                enable row level security;
alter table billing_skus                   enable row level security;
alter table billing_accounts               enable row level security;
alter table billing_trial_claims           enable row level security;
alter table credit_grants                  enable row level security;
alter table credit_reservations            enable row level security;
alter table credit_reservation_allocations enable row level security;
alter table credit_charges                 enable row level security;
alter table credit_ledger                  enable row level security;
alter table billing_usage                  enable row level security;
alter table billing_events                 enable row level security;
alter table credit_budgets                 enable row level security;

-- Prices are public information: the pricing page reads them signed out.
drop policy if exists rate_cards_read on rate_cards;
create policy rate_cards_read on rate_cards for select using (true);
drop policy if exists rate_card_items_read on rate_card_items;
create policy rate_card_items_read on rate_card_items for select using (true);
drop policy if exists billing_skus_read on billing_skus;
create policy billing_skus_read on billing_skus for select using (status <> 'retired' or is_admin());

-- Everything else: your own rows (and an admin, who sees the whole book).
-- No write policy anywhere: money moves only through the functions below.
drop policy if exists billing_accounts_own on billing_accounts;
create policy billing_accounts_own on billing_accounts for select
  using (owner_id = auth.uid() or is_admin());
drop policy if exists credit_grants_own on credit_grants;
create policy credit_grants_own on credit_grants for select
  using (owner_id = auth.uid() or is_admin());
drop policy if exists credit_reservations_own on credit_reservations;
create policy credit_reservations_own on credit_reservations for select
  using (owner_id = auth.uid() or actor_id = auth.uid() or is_admin());
drop policy if exists credit_alloc_own on credit_reservation_allocations;
create policy credit_alloc_own on credit_reservation_allocations for select
  using (owner_id = auth.uid() or is_admin());
drop policy if exists credit_charges_own on credit_charges;
create policy credit_charges_own on credit_charges for select
  using (owner_id = auth.uid() or actor_id = auth.uid() or is_admin());
drop policy if exists credit_ledger_own on credit_ledger;
create policy credit_ledger_own on credit_ledger for select
  using (owner_id = auth.uid() or is_admin());
drop policy if exists billing_usage_own on billing_usage;
create policy billing_usage_own on billing_usage for select
  using (owner_id = auth.uid() or is_admin());
drop policy if exists billing_events_admin on billing_events;
create policy billing_events_admin on billing_events for select using (is_admin());
drop policy if exists credit_budgets_read on credit_budgets;
create policy credit_budgets_read on credit_budgets for select
  using (project_id in (select id from projects where owner_id = auth.uid())
         or project_id in (select shared_projects('viewer')) or is_admin());

revoke insert, update, delete, truncate on
  rate_cards, rate_card_items, billing_skus, billing_accounts, billing_trial_claims,
  credit_grants, credit_reservations, credit_reservation_allocations, credit_charges,
  credit_ledger, billing_usage, billing_events, credit_budgets
  from anon, authenticated;
revoke select on billing_trial_claims, billing_events from anon, authenticated;
grant select on billing_events to authenticated;  -- the policy above admits admins only

-- A member's balance moves while they watch it.
do $$ begin
  begin alter publication supabase_realtime add table credit_ledger;    exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table billing_accounts; exception when duplicate_object then null; end;
end $$;

-- ====================================== the plan column moves with Stripe ==
-- The guard let only an admin change a plan — which, since is_admin() reads
-- auth.uid(), refused the service role too, i.e. the Stripe webhook could
-- never have moved anybody's plan. Billing sync sets a transaction-local flag
-- only a SECURITY DEFINER function can set (PostgREST exposes no set_config).
create or replace function neon_guard_profile_role() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.role is distinct from old.role and not public.is_admin() then
    raise exception 'only an admin can change an account role' using errcode = '42501';
  end if;
  if (new.plan        is distinct from old.plan
   or new.plan_until  is distinct from old.plan_until
   or new.plan_source is distinct from old.plan_source)
     and not public.is_admin()
     and coalesce(auth.role(), '') <> 'service_role'
     and coalesce(current_setting('qamba.billing', true), '') <> '1'
     and not (auth.role() is null and session_user <> 'authenticator') then
    raise exception 'only an admin can change an account plan' using errcode = '42501';
  end if;
  new.id := old.id;
  return new;
end $$;

-- ================================================================ helpers ==
create or replace function _uuid_or_null(p text) returns uuid
language plpgsql immutable as $$
begin
  if p is null or p !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  return p::uuid;
end $$;

create or replace function _num(p text) returns numeric
language plpgsql immutable as $$
begin
  if p is null or p !~ '^\s*-?[0-9]+(\.[0-9]+)?\s*$' then return null; end if;
  return p::numeric;
end $$;

create or replace function _jtrue(p jsonb) returns boolean
language sql immutable as $$
  select coalesce(p = 'true'::jsonb or (jsonb_typeof(p) = 'number' and p::text <> '0')
                  or (jsonb_typeof(p) = 'string' and lower(p #>> '{}') in ('true','1','yes')), false)
$$;

-- `*` is the only wildcard; everything else in a pattern is literal.
create or replace function _glob(p_value text, p_pattern text) returns boolean
language sql immutable as $$
  select coalesce(p_value, '') ilike
         replace(replace(replace(replace(p_pattern, '\', '\\'), '%', '\%'), '_', '\_'), '*', '%')
$$;

-- The delivery tier a hosted provider bills by: the job's own `resolution`
-- when it names one, else the SHORT edge (so one label is right both ways up).
create or replace function _res_tier(p_payload jsonb) returns text
language plpgsql immutable as $$
declare
  r text := lower(coalesce(p_payload->>'resolution', ''));
  w int := coalesce(_num(p_payload->>'width'), 0);
  h int := coalesce(_num(p_payload->>'height'), 0);
  s int;
begin
  if r ~ '^[0-9]+p$' or r in ('2k','4k') then return r; end if;
  s := least(nullif(w, 0), nullif(h, 0));
  if s is null then return null; end if;
  return case when s <= 480 then '480p' when s <= 720 then '720p' when s <= 1080 then '1080p'
              when s <= 1440 then '1440p' else '2160p' end;
end $$;

create or replace function _wallet_admin(p_user uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select p_user is not null
     and exists (select 1 from profiles where id = p_user and role = 'admin')
$$;

-- The card a quote is priced on: the newest ACTIVE one, else the newest draft.
-- A draft card is what exists today; every quote says which it was.
create or replace function rate_card_version() returns text
language sql stable security definer set search_path = public as $$
  select version from rate_cards where status in ('active','draft')
  order by (status = 'active') desc, effective_at desc limit 1
$$;

create or replace function _rate_item(p_version text, p_op text, p_kind text, p_model text,
                                      p_plane text default 'pod')
returns rate_card_items
language sql stable security definer set search_path = public as $$
  select i.* from rate_card_items i
  where i.version = p_version and i.operation = p_op
    and i.plane in ('any', p_plane)
    and (cardinality(i.kinds) = 0 or p_kind = any (i.kinds))
    and (cardinality(i.models) = 0
         or exists (select 1 from unnest(i.models) m where _glob(p_model, m)))
  order by
    exists (select 1 from unnest(i.models) m where lower(m) = lower(coalesce(p_model, ''))) desc,
    i.priority desc,
    coalesce((select max(length(m)) from unnest(i.models) m where _glob(p_model, m)), 0) desc,
    (cardinality(i.kinds) > 0) desc,
    i.item_key
  limit 1
$$;

create or replace function _wallet_account(p_owner uuid) returns billing_accounts
language plpgsql security definer set search_path = public as $$
declare a billing_accounts;
begin
  insert into billing_accounts (owner_id) values (p_owner) on conflict (owner_id) do nothing;
  select * into a from billing_accounts where owner_id = p_owner for update;
  return a;
end $$;

create or replace function _wallet_available(p_owner uuid) returns bigint
language sql stable security definer set search_path = public as $$
  select coalesce((select sum(remaining_micro) from credit_grants
                    where owner_id = p_owner and status = 'active'
                      and (expires_at is null or expires_at > now())), 0)::bigint
       - coalesce((select debt_micro from billing_accounts where owner_id = p_owner), 0)
$$;

-- The plan that decides allowances. Only a live subscription counts; a lapsed,
-- unpaid or never-started one is the free plan.
create or replace function _wallet_plan(p_owner uuid) returns text
language sql stable security definer set search_path = public as $$
  select coalesce((select case when status in ('active','trialing','past_due') then plan else 'free' end
                     from billing_accounts where owner_id = p_owner), 'free')
$$;

create or replace function _allowance_limit(p_owner uuid, p_key text) returns int
language sql stable security definer set search_path = public as $$
  select coalesce((
    select _num(s.meta->'allowances'->>p_key)::int
      from billing_skus s
     where s.kind = 'plan' and s.plan = _wallet_plan(p_owner) and s.status <> 'retired'
     order by (s.credit_level is not distinct from
               (select credit_level from billing_accounts where owner_id = p_owner)) desc,
              s.credit_level nulls first
     limit 1), 0)
$$;

-- ========================================================= price_job =======
-- What one job costs, in credits, BEFORE it runs. Pure read: it never writes.
-- Returns {kind, op, model, item_key, units, unit, unit_credits, mult, credits,
-- price_micro, fanout_micro, trial_unit, allowance, provenance, resolution,
-- note, rate_card_version, refusal}. A refusal is a reason to refuse the job,
-- never an error, so a quote can list every refusal in a batch at once.
create or replace function price_job(p_job jsonb, p_owner uuid default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_ver    text := rate_card_version();
  v_card   rate_cards;
  v_kind   text := coalesce(p_job->>'kind', '');
  v_lane   text := coalesce(p_job->>'lane', 'gpu');
  v_p      jsonb := coalesce(p_job->'payload', '{}'::jsonb);
  v_model  text := coalesce(nullif(p_job->>'model_id', ''), nullif(v_p->>'model_key', ''));
  v_op     text;
  v_units  numeric := 1;
  v_unit   text := 'call';
  v_mult   numeric := 1;
  v_item   rate_card_items;
  v_cat    model_catalog;
  v_uc     numeric;      -- credits per unit
  v_cred   numeric := 0; -- credits for the job itself
  v_fan    numeric := 0; -- credits the job will make its children spend
  v_res    text;
  v_note   text;
  v_ref    text;
  v_trial  text;
  v_allow  text;
  v_prov   text;
  v_usd    numeric;
  v_ms     numeric;
  v_n      numeric;
  v_blk    record;
  v_tmp    numeric;
  v_age    numeric;
  v_hosted boolean := false;
begin
  if v_ver is null then
    return jsonb_build_object('refusal', 'no_rate_card', 'note', 'no rate card is published');
  end if;
  select * into v_card from rate_cards where version = v_ver;

  -- A catalog id or a model_map key ('krea2' is 'krea2-local'): a model that
  -- resolves to a SUPPLIER's row is priced as the supplier bills it, whatever
  -- lane carries it (the pod renders a planner's sheets on gpt-image too).
  if v_kind in ('image_gen','api_generate') and v_model is not null then
    select * into v_cat from model_catalog
     where id = v_model or id = v_model || '-local'
     order by (id = v_model) desc limit 1;
    v_hosted := found and v_cat.provider <> 'local';
  end if;

  -- ---- the member's own machine ------------------------------------------
  if v_lane = 'local' then
    if v_kind = 'image_gen' and v_hosted and v_cat.kind = 'image' then
      v_op := 'image';   -- a studio-HOSTED image: the edge function pays the provider
    else
      return jsonb_build_object('kind', v_kind, 'op', 'free', 'credits', 0, 'price_micro', 0,
        'fanout_micro', 0, 'note', 'runs on your own machine', 'rate_card_version', v_ver);
    end if;
  end if;

  -- ---- kinds that are never billed ---------------------------------------
  if v_op is null and v_kind in ('asset_ingest','patch_splice','assemble_take','block_from_clip',
      'audio_slice','frame_extract','sheet_compose','speech_levels','embed','take_review',
      'visual_review_batch','sequence_review','assemble_cut','cue_sheet','animatic_render',
      'byok_gen') then
    return jsonb_build_object('kind', v_kind, 'op', 'free', 'credits', 0, 'price_micro', 0,
      'fanout_micro', 0, 'rate_card_version', v_ver);
  end if;
  if v_op is null and v_kind in ('video','image','audio','compose','gc_sweep') then
    return jsonb_build_object('kind', v_kind, 'refusal', 'admin_only',
      'note', 'this job kind runs only on the studio''s own account', 'rate_card_version', v_ver);
  end if;

  -- ---- the episode fan-out: free itself, holds for its blocks ------------
  if v_op is null and v_kind = 'launch_render' then
    v_model := coalesce(nullif(v_p #>> '{params,model_key}', ''), nullif(v_p->>'model_key', ''),
                        v_model, 'minimax-h3');
    select coalesce(sum(b.duration_ms), 0) into v_ms
      from beats b join scenes s on s.id = b.scene_id
     where s.storyboard_id = _uuid_or_null(v_p->>'storyboard_id');
    select * into v_item from _rate_item(v_ver, 'video', 'master_pass', v_model);
    v_uc := coalesce(v_item.credits, 6.67);
    v_fan := (v_ms / 1000.0) * v_uc
             * (case when _jtrue(v_p #> '{params,refine}') then 2 else 1 end) * 1.1;
    return jsonb_build_object('kind', v_kind, 'op', 'free', 'model', v_model, 'credits', 0,
      'price_micro', 0, 'fanout_micro', (ceil(v_fan) * 1000000)::bigint,
      'note', format('holds %s s of %s blocks for the episode', round(v_ms / 1000.0, 1), v_model),
      'rate_card_version', v_ver);
  end if;

  -- ---- the LLM lane: planning is priced, the rest rides allowances --------
  if v_op is null and v_kind = 'llm_task' then
    if coalesce(v_p->>'task', '') <> 'plan_storyboard' then
      return jsonb_build_object('kind', v_kind, 'op', 'free', 'credits', 0, 'price_micro', 0,
        'fanout_micro', 0, 'rate_card_version', v_ver);
    end if;
    v_op := 'reasoning'; v_model := 'plan_storyboard';
    select * into v_item from _rate_item(v_ver, 'reasoning', 'llm_task', 'plan_storyboard');
    v_units := 1; v_unit := coalesce(v_item.unit, 'plan');
    v_cred := coalesce(v_item.credits, 50);
    -- What the plan queues on its own: reference sheets, panels, voice clips,
    -- and the whole episode when it launches itself (tier 1 / auto_launch).
    declare
      v_len  numeric := coalesce(_num(v_p #>> '{brief,duration_target_ms}'),
                                 _num(v_p->>'duration_target_ms'),
                                 _num(v_p->>'length_ms'), 60000) / 1000.0;
      v_img  text := coalesce(nullif(v_p->>'image_model', ''), 'krea2');
      v_vid  text := coalesce(nullif(v_p #>> '{params,model_key}', ''),
                              nullif(v_p->>'video_model', ''), 'minimax-h3');
      v_imgc numeric; v_vidc numeric; v_ttsc numeric;
    begin
      select credits into v_imgc from _rate_item(v_ver, 'image', 'image_gen', v_img);
      select credits into v_vidc from _rate_item(v_ver, 'video', 'master_pass', v_vid);
      select credits into v_ttsc from _rate_item(v_ver, 'audio', 'tts', '');
      v_imgc := coalesce(v_imgc, 8); v_vidc := coalesce(v_vidc, 6.67); v_ttsc := coalesce(v_ttsc, 4);
      if not (v_p ? 'plan_refs' and not _jtrue(v_p->'plan_refs'))
         and not (v_p ? 'ref_sheets' and not _jtrue(v_p->'ref_sheets')) then
        v_fan := v_fan + 16 * v_imgc;
        if not (v_p ? 'scene_panels' and not _jtrue(v_p->'scene_panels')) then
          v_fan := v_fan + ceil(v_len / 4.0) * v_imgc;
        end if;
      end if;
      if not (v_p #> '{brief,voice_refs}' is not null and not _jtrue(v_p #> '{brief,voice_refs}')) then
        v_fan := v_fan + 4 * v_ttsc;
      end if;
      if _jtrue(v_p->'auto_launch') or coalesce(_num(v_p->>'tier'), 2) = 1 then
        v_fan := v_fan + v_len * v_vidc;
      end if;
      v_fan := v_fan * 1.25;   -- an estimate; the headroom a quote asks you to approve
    end;
    v_allow := v_item.allowance; v_prov := coalesce(v_item.provenance, 'draft');
    return jsonb_build_object('kind', v_kind, 'op', v_op, 'model', v_model,
      'item_key', v_item.item_key, 'units', 1, 'unit', v_unit, 'unit_credits', v_cred,
      'mult', 1, 'credits', ceil(v_cred), 'price_micro', (ceil(v_cred) * 1000000)::bigint,
      'fanout_micro', (ceil(v_fan) * 1000000)::bigint, 'allowance', v_allow,
      'provenance', v_prov, 'rate_card_version', v_ver);
  end if;

  -- ---- hosted providers (api lane, or a studio-hosted image) --------------
  if v_kind = 'api_generate' or (v_kind = 'image_gen' and v_hosted) then
    if v_cat.id is null then
      return jsonb_build_object('kind', v_kind, 'refusal', 'unknown_model',
        'note', format('%s is not in the model catalog', coalesce(v_model, '(none)')),
        'rate_card_version', v_ver);
    end if;
    v_op := case v_cat.kind when 'video' then 'video' when 'image' then 'image'
                            when 'audio' then 'audio' else null end;
    if v_op is null then
      return jsonb_build_object('kind', v_kind, 'refusal', 'unpriced',
        'note', format('%s rows are not sold here', v_cat.kind), 'rate_card_version', v_ver);
    end if;
    if v_op = 'video' then
      v_ms := coalesce(_num(v_p->>'duration_ms'), _num(v_p->>'duration') * 1000,
                       _num(v_p->>'seconds') * 1000, 5000);
      if v_cat.max_seconds is not null then v_ms := least(v_ms, v_cat.max_seconds * 1000); end if;
      if v_cat.provider = 'atlas' then
        -- Atlas snaps up to a model minimum; quote the same charged duration.
        v_ms := greatest(v_ms, coalesce(_num(v_cat.pricing->>'min_seconds'), 1) * 1000);
        if coalesce(v_p->>'mode', 't2v') in ('edit','extend') then
          return jsonb_build_object('refusal', 'unpriced_mode', 'rate_card_version', v_ver);
        end if;
      end if;
      v_units := ceil(v_ms / 1000.0); v_unit := 'second';
      -- Reference VIDEO seconds are billed on top by the Seedance family.
      if v_cat.family like 'seedance%' and jsonb_typeof(v_p->'ref_video_asset_ids') = 'array' then
        select v_units + coalesce(ceil(sum(a.duration_ms) / 1000.0), 0) into v_units
          from assets a
         where a.id in (select _uuid_or_null(x) from jsonb_array_elements_text(v_p->'ref_video_asset_ids') x);
      end if;
    elsif v_op = 'image' then
      v_units := greatest(1, coalesce(_num(v_p->>'n'), _num(v_p->>'count'), 1)); v_unit := 'image';
    else
      v_units := greatest(1, ceil(length(coalesce(v_p->>'text', '')) / 500.0)); v_unit := '500_chars';
    end if;
    select * into v_item from _rate_item(v_ver, v_op, v_kind, v_model, 'hosted');
    if v_item.item_key is null or v_item.formula = 'supply' then
      -- supplier price x markup, per unit
      v_res := _res_tier(v_p);
      v_usd := null;
      if jsonb_typeof(v_cat.pricing->'by_resolution') = 'object' then
        select _num(e.value) into v_usd from jsonb_each_text(v_cat.pricing->'by_resolution') e
         where lower(e.key) = lower(coalesce(v_res, '')) limit 1;
        if v_usd is null then   -- tier unknown: never under-charge
          select max(_num(e.value)) into v_usd from jsonb_each_text(v_cat.pricing->'by_resolution') e;
        end if;
      end if;
      v_usd := coalesce(v_usd, _num(v_cat.pricing->>'usd'));
      if v_op = 'image' and _num(v_cat.pricing->>'above_px') is not null
         and coalesce(_num(v_p->>'width'), 0) * coalesce(_num(v_p->>'height'), 0)
             > _num(v_cat.pricing->>'above_px') then
        v_usd := coalesce(_num(v_cat.pricing->>'usd_above'), v_usd);
      end if;
      if v_usd is null or v_usd <= 0 then
        return jsonb_build_object('kind', v_kind, 'model', v_model, 'refusal', 'price_unknown',
          'note', format('no supplier price is published for %s', v_model), 'rate_card_version', v_ver);
      end if;
      v_age := extract(epoch from now() - coalesce(
                 (v_cat.pricing->>'verified_at')::timestamptz, now())) / 86400.0;
      if v_age > v_card.stale_after_days then
        return jsonb_build_object('kind', v_kind, 'model', v_model, 'refusal', 'price_stale',
          'note', format('%s was last price-checked %s days ago', v_model, floor(v_age)),
          'rate_card_version', v_ver);
      end if;
      v_uc := v_usd * v_card.credits_per_usd * v_card.supply_markup;
      v_cred := v_units * v_uc;
      -- extra reference images beyond the free count, where a supplier bills them
      if jsonb_typeof(v_cat.pricing->'ref_images') = 'object'
         and jsonb_typeof(v_p->'ref_asset_ids') = 'array' then
        v_n := greatest(0, jsonb_array_length(v_p->'ref_asset_ids')
                           - coalesce(_num(v_cat.pricing #>> '{ref_images,free}'), 0));
        v_cred := v_cred + v_n * coalesce(_num(v_cat.pricing #>> '{ref_images,usd}'), 0)
                               * v_card.credits_per_usd * v_card.supply_markup;
      end if;
      v_prov := format('supply x%s', v_card.supply_markup);
    else
      v_uc := v_item.credits; v_cred := v_units * v_uc; v_prov := v_item.provenance;
    end if;
    v_trial := case when v_item.trial_unit = 'images' then 'images' end;
    return jsonb_build_object('kind', v_kind, 'op', v_op, 'model', v_model,
      'item_key', coalesce(v_item.item_key, 'supply'), 'units', v_units, 'unit', v_unit,
      'unit_credits', round(v_uc, 4), 'mult', 1, 'credits', ceil(v_cred),
      'price_micro', (ceil(v_cred) * 1000000)::bigint, 'fanout_micro', 0,
      'trial_unit', v_trial, 'provenance', v_prov, 'resolution', v_res, 'hosted', true,
      'rate_card_version', v_ver);
  end if;

  -- ---- pod video -----------------------------------------------------------
  if v_kind in ('master_pass','clip_gen','patch_flf','video_edit','transition_gen') then
    v_op := 'video'; v_unit := 'second';
    if v_kind = 'master_pass' then
      select * into v_blk from generation_blocks where id = _uuid_or_null(v_p->>'block_id');
      if found then
        v_ms := greatest(0, coalesce(v_blk.t_end_ms, 0) - coalesce(v_blk.t_start_ms, 0));
        v_model := coalesce(nullif(v_p->>'model_key', ''), nullif(v_blk.params->>'model_key', ''),
                            v_model, 'minimax-h3');
        if _jtrue(v_p->'refine') or _jtrue(v_blk.params->'refine') then v_mult := 2;
        elsif _jtrue(v_p->'split_pass') or _jtrue(v_blk.params->'split_pass') then v_mult := 1.15;
        end if;
      else
        v_ms := 15000; v_model := coalesce(v_model, 'minimax-h3');
        v_note := 'block not found — priced as the longest pass';
      end if;
      -- A QA correction is on the studio up to the plan's allowance.
      if _jtrue(v_p->'review_retake') or v_p #>> '{correction,kind}' = 'qa_defect' then
        v_allow := 'qa_corrections';
      end if;
    elsif v_kind = 'clip_gen' then
      v_ms := coalesce(_num(v_p->>'duration_ms'), 5000);
      v_model := case when v_p ? 'workflow_id' then 'workflow' else coalesce(v_model, 'minimax-h3') end;
    elsif v_kind = 'patch_flf' then
      v_ms := least(15000, greatest(0, coalesce(_num(v_p->>'out_ms'), 0)
                                        - coalesce(_num(v_p->>'in_ms'), 0)) * 1.5);
      select coalesce(nullif(params->>'model_key', ''), v_model, 'minimax-h3') into v_model
        from generation_blocks where id = _uuid_or_null(v_p->>'block_id');
      v_model := coalesce(v_model, 'minimax-h3');
    elsif v_kind = 'video_edit' then
      select least(15000, coalesce(duration_ms, 15000)) into v_ms
        from assets where id = _uuid_or_null(v_p->>'source_asset_id');
      v_ms := coalesce(v_ms, 15000); v_model := coalesce(v_model, 'minimax-h3');
    else
      v_ms := coalesce(_num(v_p->>'dur_ms'), 3000); v_model := coalesce(v_model, 'minimax-h3');
    end if;
    v_units := greatest(1, ceil(v_ms / 1000.0));
    select * into v_item from _rate_item(v_ver, 'video', v_kind, v_model);
    if v_item.item_key is null then
      return jsonb_build_object('kind', v_kind, 'model', v_model, 'refusal', 'unpriced',
        'note', format('no rate for %s on %s', v_kind, v_model), 'rate_card_version', v_ver);
    end if;
    v_uc := v_item.credits;
    v_cred := v_units * v_uc * v_mult;
    if v_item.trial_unit = 'blocks' and v_kind in ('master_pass','clip_gen') and v_units <= 5
       and v_mult = 1 then
      v_trial := 'blocks';
    end if;
    v_allow := coalesce(v_allow, v_item.allowance);
    return jsonb_build_object('kind', v_kind, 'op', v_op, 'model', v_model,
      'item_key', v_item.item_key, 'units', v_units, 'unit', v_unit, 'unit_credits', v_uc,
      'mult', v_mult, 'credits', ceil(v_cred), 'price_micro', (ceil(v_cred) * 1000000)::bigint,
      'fanout_micro', 0, 'trial_unit', v_trial, 'allowance', v_allow,
      'provenance', v_item.provenance, 'note', v_note, 'rate_card_version', v_ver);
  end if;

  -- ---- pod images ----------------------------------------------------------
  if v_kind in ('image_gen','orbit_sheet','refmod_create') then
    v_op := 'image';
    v_model := coalesce(v_model, case v_kind when 'image_gen' then 'krea2' else v_kind end);
    v_unit := case v_kind when 'orbit_sheet' then 'sheet' when 'refmod_create' then 'call' else 'image' end;
    select * into v_item from _rate_item(v_ver, 'image', v_kind, v_model, 'pod');
    if v_item.item_key is null then
      return jsonb_build_object('kind', v_kind, 'model', v_model, 'refusal', 'unpriced',
        'note', format('no rate for %s on %s', v_kind, v_model), 'rate_card_version', v_ver);
    end if;
    v_uc := v_item.credits; v_cred := v_uc;
    return jsonb_build_object('kind', v_kind, 'op', v_op, 'model', v_model,
      'item_key', v_item.item_key, 'units', 1, 'unit', v_unit, 'unit_credits', v_uc, 'mult', 1,
      'credits', ceil(v_cred), 'price_micro', (ceil(v_cred) * 1000000)::bigint, 'fanout_micro', 0,
      'trial_unit', case when v_item.trial_unit = 'images' then 'images' end,
      'provenance', v_item.provenance, 'rate_card_version', v_ver);
  end if;

  -- ---- audio ---------------------------------------------------------------
  if v_kind in ('music_gen','sfx_gen','v2a_gen','tts','voice_clone') then
    v_op := 'audio';
    if v_kind = 'music_gen' then
      v_units := ceil(coalesce(_num(v_p->>'duration_ms'), 60000) / 1000.0); v_unit := 'second';
      v_model := coalesce(v_model, 'minimax-music3');
    elsif v_kind = 'sfx_gen' then
      v_units := ceil(coalesce(_num(v_p->>'duration_ms'), 5000) / 1000.0); v_unit := 'second';
    elsif v_kind = 'v2a_gen' then
      select duration_ms into v_ms from assets where id = _uuid_or_null(v_p->>'source_asset_id');
      v_units := ceil(coalesce(_num(v_p->>'duration_ms'), v_ms, 8000) / 1000.0); v_unit := 'second';
    elsif v_kind = 'tts' then
      v_units := greatest(1, ceil(length(coalesce(v_p->>'text', '')) / 500.0)); v_unit := '500_chars';
    else
      v_units := 1; v_unit := 'call';
    end if;
    select * into v_item from _rate_item(v_ver, 'audio', v_kind, coalesce(v_model, ''));
    if v_item.item_key is null then
      return jsonb_build_object('kind', v_kind, 'refusal', 'unpriced',
        'note', format('no rate for %s', v_kind), 'rate_card_version', v_ver);
    end if;
    v_uc := v_item.credits; v_cred := v_units * v_uc;
    return jsonb_build_object('kind', v_kind, 'op', v_op, 'model', v_model,
      'item_key', v_item.item_key, 'units', v_units, 'unit', v_unit, 'unit_credits', v_uc,
      'mult', 1, 'credits', ceil(v_cred), 'price_micro', (ceil(v_cred) * 1000000)::bigint,
      'fanout_micro', 0, 'provenance', v_item.provenance, 'rate_card_version', v_ver);
  end if;

  -- ---- finishing -----------------------------------------------------------
  if v_kind like 'post\_%' or v_kind = 'image_upscale' then
    v_op := 'finishing';
    if v_kind = 'image_upscale' then
      v_units := 1; v_unit := 'image';
    else
      select duration_ms into v_ms from assets
       where id = _uuid_or_null(coalesce(v_p->>'asset_id', v_p->>'source_asset_id'));
      v_units := greatest(1, ceil(coalesce(v_ms, 15000) / 1000.0)); v_unit := 'second';
    end if;
    select * into v_item from _rate_item(v_ver, 'finishing', v_kind, '');
    if v_item.item_key is null then
      return jsonb_build_object('kind', v_kind, 'refusal', 'unpriced',
        'note', format('no rate for %s', v_kind), 'rate_card_version', v_ver);
    end if;
    v_uc := v_item.credits; v_cred := v_units * v_uc;
    return jsonb_build_object('kind', v_kind, 'op', v_op, 'item_key', v_item.item_key,
      'units', v_units, 'unit', v_unit, 'unit_credits', v_uc, 'mult', 1, 'credits', ceil(v_cred),
      'price_micro', (ceil(v_cred) * 1000000)::bigint, 'fanout_micro', 0,
      'provenance', v_item.provenance, 'rate_card_version', v_ver);
  end if;

  -- ---- a cut render: free, unless the post chain puts it on the GPU --------
  if v_kind in ('tl_render','clip_render') then
    if v_lane <> 'gpu' then
      return jsonb_build_object('kind', v_kind, 'op', 'free', 'credits', 0, 'price_micro', 0,
        'fanout_micro', 0, 'rate_card_version', v_ver);
    end if;
    with c as (
      select cl.duration_ms,
             case when jsonb_typeof(cl.post) = 'object' then cl.post
                  else coalesce(pr.settings->'post', '{}'::jsonb) end as chain
        from clips cl
        join tracks t on t.id = cl.track_id
        join timelines tl on tl.id = t.timeline_id
        left join projects pr on pr.id = tl.project_id
       where t.kind = 'video' and not coalesce(cl.disabled, false)
         and ((v_kind = 'tl_render' and tl.id = _uuid_or_null(v_p->>'timeline_id'))
           or (v_kind = 'clip_render' and cl.id = _uuid_or_null(v_p->>'clip_id')))
    )
    select coalesce(sum(ceil(c.duration_ms / 1000.0) * i.credits), 0) into v_cred
      from c
      cross join lateral jsonb_each(c.chain) op
      join rate_card_items i on i.version = v_ver and i.operation = 'finishing'
                            and i.meta->>'op' = op.key
     where op.value = 'true'::jsonb;
    return jsonb_build_object('kind', v_kind, 'op', 'finishing', 'item_key', 'finishing.chain',
      'units', 1, 'unit', 'render', 'unit_credits', v_cred, 'mult', 1, 'credits', ceil(v_cred),
      'price_micro', (ceil(v_cred) * 1000000)::bigint, 'fanout_micro', 0,
      'provenance', 'draft', 'note', 'the post chain''s passes over every clip', 'rate_card_version', v_ver);
  end if;

  return jsonb_build_object('kind', v_kind, 'refusal', 'unknown_kind',
    'note', format('%s has no price', v_kind), 'rate_card_version', v_ver);
end $$;

-- =============================================== moving money =============
-- Take up to p_amount out of the payer's grants (earliest expiry first) into
-- a reservation. Raises insufficient_credits rather than taking part of it.
create or replace function _wallet_hold(p_res uuid, p_amount bigint) returns void
language plpgsql security definer set search_path = public as $$
declare
  r   credit_reservations;
  g   record;
  need bigint := p_amount;
  take bigint;
  seq int;
begin
  if p_amount <= 0 then return; end if;
  select * into r from credit_reservations where id = p_res for update;
  if _wallet_available(r.owner_id) < p_amount then
    raise exception 'insufficient_credits' using errcode = 'P0001',
      detail = jsonb_build_object('need_micro', p_amount,
                                  'available_micro', greatest(_wallet_available(r.owner_id), 0))::text;
  end if;
  select coalesce(max(a.seq), 0) into seq from credit_reservation_allocations a where a.reservation_id = p_res;
  for g in select * from credit_grants
            where owner_id = r.owner_id and status = 'active' and remaining_micro > 0
              and (expires_at is null or expires_at > now())
            order by expires_at nulls last, created_at
            for update loop
    exit when need <= 0;
    take := least(need, g.remaining_micro);
    update credit_grants set remaining_micro = remaining_micro - take where id = g.id;
    seq := seq + 1;
    insert into credit_reservation_allocations (reservation_id, grant_id, owner_id, seq, held_micro)
    values (p_res, g.id, r.owner_id, seq, take);
    need := need - take;
  end loop;
  if need > 0 then
    -- debt ate into the grants' headroom; the check above should have caught it
    raise exception 'insufficient_credits' using errcode = 'P0001',
      detail = jsonb_build_object('need_micro', p_amount, 'short_micro', need)::text;
  end if;
  update credit_reservations set held_micro = held_micro + p_amount where id = p_res;
  insert into credit_ledger (owner_id, actor_id, project_id, entry, delta_available_micro,
                             delta_reserved_micro, amount_micro, reservation_id)
  values (r.owner_id, r.actor_id, r.project_id, 'reserve', -p_amount, p_amount, p_amount, p_res);
end $$;

-- Consume settled credits from the reservation's allocations, FIFO.
create or replace function _wallet_consume(p_res uuid, p_amount bigint) returns void
language plpgsql security definer set search_path = public as $$
declare a record; need bigint := p_amount; take bigint;
begin
  for a in select * from credit_reservation_allocations
            where reservation_id = p_res and held_micro - settled_micro - released_micro > 0
            order by seq for update loop
    exit when need <= 0;
    take := least(need, a.held_micro - a.settled_micro - a.released_micro);
    update credit_reservation_allocations set settled_micro = settled_micro + take where id = a.id;
    need := need - take;
  end loop;
end $$;

-- Give p_amount back to the grants it came from, LIFO. Into a grant that has
-- since expired or been revoked it is FORFEITED — releasing into an expired
-- grant must not revive it, or a reservation would be a way to hoard credits.
create or replace function _wallet_return(p_res uuid, p_amount bigint, p_charge uuid default null,
                                          p_job uuid default null, p_note text default null)
returns void
language plpgsql security definer set search_path = public as $$
declare
  r credit_reservations; a record; g credit_grants;
  need bigint := p_amount; take bigint; restored bigint := 0; lost bigint := 0;
begin
  if p_amount <= 0 then return; end if;
  select * into r from credit_reservations where id = p_res for update;
  for a in select * from credit_reservation_allocations
            where reservation_id = p_res and held_micro - settled_micro - released_micro > 0
            order by seq desc for update loop
    exit when need <= 0;
    take := least(need, a.held_micro - a.settled_micro - a.released_micro);
    select * into g from credit_grants where id = a.grant_id for update;
    if g.status = 'active' and (g.expires_at is null or g.expires_at > now()) then
      update credit_grants set remaining_micro = remaining_micro + take where id = g.id;
      update credit_reservation_allocations set released_micro = released_micro + take where id = a.id;
      restored := restored + take;
    else
      update credit_reservation_allocations
         set released_micro = released_micro + take, forfeited_micro = forfeited_micro + take
       where id = a.id;
      lost := lost + take;
    end if;
    need := need - take;
  end loop;
  update credit_reservations set released_micro = released_micro + (p_amount - need) where id = p_res;
  if restored > 0 then
    insert into credit_ledger (owner_id, actor_id, project_id, entry, delta_available_micro,
                               delta_reserved_micro, amount_micro, reservation_id, charge_id, job_id, note)
    values (r.owner_id, r.actor_id, r.project_id, 'release', restored, -restored, restored,
            p_res, p_charge, p_job, p_note);
  end if;
  if lost > 0 then
    insert into credit_ledger (owner_id, actor_id, project_id, entry, delta_reserved_micro,
                               amount_micro, reservation_id, charge_id, job_id, note)
    values (r.owner_id, r.actor_id, r.project_id, 'forfeit', -lost, lost, p_res, p_charge, p_job,
            'released into a grant that had expired');
  end if;
end $$;

-- Spending limits: a project budget, an episode budget, the account's month.
-- Committed spend is what left the grants for that scope and has not come back.
create or replace function _wallet_check_budgets(p_owner uuid, p_project uuid, p_episode uuid,
                                                 p_add bigint) returns void
language plpgsql security definer set search_path = public as $$
declare lim bigint; used bigint; mb bigint;
begin
  if p_add <= 0 then return; end if;
  if p_project is not null then
    select limit_micro into lim from credit_budgets where project_id = p_project and episode_id is null;
    if lim is not null then
      select coalesce(sum(held_micro - released_micro), 0) into used
        from credit_reservations where project_id = p_project;
      if used + p_add > lim then
        raise exception 'budget_exceeded' using errcode = 'P0001',
          detail = jsonb_build_object('scope', 'project', 'limit_micro', lim, 'used_micro', used,
                                      'need_micro', p_add)::text;
      end if;
    end if;
  end if;
  if p_episode is not null then
    select limit_micro into lim from credit_budgets where episode_id = p_episode;
    if lim is not null then
      select coalesce(sum(held_micro - released_micro), 0) into used
        from credit_reservations where episode_id = p_episode;
      if used + p_add > lim then
        raise exception 'budget_exceeded' using errcode = 'P0001',
          detail = jsonb_build_object('scope', 'episode', 'limit_micro', lim, 'used_micro', used,
                                      'need_micro', p_add)::text;
      end if;
    end if;
  end if;
  select monthly_budget_micro into mb from billing_accounts where owner_id = p_owner;
  if mb is not null then
    select coalesce(sum(held_micro - released_micro), 0) into used
      from credit_reservations
     where owner_id = p_owner and created_at >= date_trunc('month', now());
    if used + p_add > mb then
      raise exception 'budget_exceeded' using errcode = 'P0001',
        detail = jsonb_build_object('scope', 'month', 'limit_micro', mb, 'used_micro', used,
                                    'need_micro', p_add)::text;
    end if;
  end if;
end $$;

-- Close a reservation once nothing it paid for can still run: unused
-- headroom goes back to the grants and the reservation is done.
create or replace function _wallet_try_close(p_res uuid) returns void
language plpgsql security definer set search_path = public as $$
declare r credit_reservations; c record; spare bigint;
begin
  if p_res is null then return; end if;
  select * into r from credit_reservations where id = p_res for update;
  if not found or r.status <> 'held' then return; end if;
  if r.kind <> 'llm' and exists (select 1 from jobs where reservation_id = p_res
                                   and status in ('queued','running')) then
    return;
  end if;
  if r.kind = 'llm' and (r.expires_at is null or r.expires_at > now()) then return; end if;
  -- a charge whose job is gone or finished without a transition we saw
  for c in select ch.* from credit_charges ch
            where ch.reservation_id = p_res and ch.status = 'pending'
              and not exists (select 1 from jobs j where j.id = ch.job_id
                                and j.status in ('queued','running')) loop
    perform _wallet_release_charge(c.id, 'reservation closed with the job not running');
  end loop;
  select * into r from credit_reservations where id = p_res for update;
  spare := r.held_micro - r.settled_micro - r.released_micro - r.pending_micro;
  if spare > 0 then perform _wallet_return(p_res, spare, null, null, 'unused headroom'); end if;
  update credit_reservations
     set status = case when settled_micro > 0 then 'settled' else 'released' end,
         closed_at = now()
   where id = p_res;
end $$;

create or replace function _wallet_settle_charge(p_charge uuid) returns void
language plpgsql security definer set search_path = public as $$
declare c credit_charges;
begin
  select * into c from credit_charges where id = p_charge for update;
  if not found or c.status <> 'pending' then return; end if;
  if c.funding = 'credits' and c.reservation_id is not null and c.price_micro > 0 then
    perform _wallet_consume(c.reservation_id, c.price_micro);
    update credit_reservations
       set pending_micro = greatest(0, pending_micro - c.price_micro),
           settled_micro = settled_micro + c.price_micro
     where id = c.reservation_id;
    insert into credit_ledger (owner_id, actor_id, project_id, entry, delta_reserved_micro,
                               amount_micro, reservation_id, charge_id, job_id, note)
    values (c.owner_id, c.actor_id, c.project_id, 'settle', -c.price_micro, c.price_micro,
            c.reservation_id, c.id, c.job_id, c.kind);
    update credit_charges set status = 'settled', settled_micro = c.price_micro, settled_at = now()
     where id = c.id;
  else
    insert into credit_ledger (owner_id, actor_id, project_id, entry, amount_micro,
                               reservation_id, charge_id, job_id, note)
    values (c.owner_id, c.actor_id, c.project_id, c.funding::text, c.price_micro,
            c.reservation_id, c.id, c.job_id,
            case c.funding when 'trial' then 'on the trial' else 'included in the plan' end);
    update credit_charges set status = 'settled', settled_at = now() where id = c.id;
  end if;
end $$;

create or replace function _wallet_release_charge(p_charge uuid, p_reason text default null)
returns void
language plpgsql security definer set search_path = public as $$
declare c credit_charges;
begin
  select * into c from credit_charges where id = p_charge for update;
  if not found or c.status <> 'pending' then return; end if;
  if c.funding = 'credits' and c.reservation_id is not null and c.price_micro > 0 then
    update credit_reservations set pending_micro = greatest(0, pending_micro - c.price_micro)
     where id = c.reservation_id;
    perform _wallet_return(c.reservation_id, c.price_micro, c.id, c.job_id, p_reason);
  elsif c.funding = 'trial' then
    update billing_accounts set
      trial_images  = trial_images  + coalesce(c.trial_unit = 'images', false)::int,
      trial_rerolls = trial_rerolls + coalesce(c.trial_unit = 'rerolls', false)::int,
      trial_blocks  = trial_blocks  + coalesce(c.trial_unit = 'blocks', false)::int
     where owner_id = c.owner_id;
  elsif c.funding = 'included' and c.allowance is not null then
    update billing_usage set used = greatest(0, used - 1)
     where owner_id = c.owner_id and key = c.allowance
       and period = date_trunc('month', c.created_at)::date;
  end if;
  update credit_charges set status = 'released', reason = coalesce(p_reason, reason) where id = c.id;
end $$;

-- ==================================================== the charge itself ====
-- Decide how one job is paid for and record it. Returns the job row with its
-- billing stamp and reservation link set. Called only by the gate trigger.
create or replace function _wallet_charge(p_new jobs, p_price jsonb, p_payer uuid, p_actor uuid,
                                          p_res uuid, p_path text, p_dry boolean)
returns jobs
language plpgsql security definer set search_path = public as $$
declare
  v_price bigint := coalesce((p_price->>'price_micro')::bigint, 0);
  v_allow text := p_price->>'allowance';
  v_trial text := p_price->>'trial_unit';
  v_acct  billing_accounts;
  v_mode  text;
  v_tunit text;
  v_limit int; v_used int;
  v_r     credit_reservations;
  v_room  bigint; v_extra bigint;
  v_charge uuid := gen_random_uuid();
  v_period date := date_trunc('month', now())::date;
  v_free  jsonb;
begin
  v_acct := _wallet_account(p_payer);

  -- 1. the plan's allowance (planning, QA corrections)
  if v_allow is not null then
    v_limit := _allowance_limit(p_payer, v_allow);
    select coalesce(max(used), 0) into v_used from billing_usage
     where owner_id = p_payer and period = v_period and key = v_allow;
    if v_used < v_limit then
      insert into billing_usage (owner_id, period, key, used) values (p_payer, v_period, v_allow, 1)
      on conflict (owner_id, period, key) do update set used = billing_usage.used + 1;
      v_mode := 'included';
    elsif v_allow = 'qa_corrections' then
      if p_dry then
        p_new.payload := jsonb_set(p_new.payload, '{billing}', jsonb_build_object(
          'mode', 'refused', 'refusal', 'correction_allowance_exhausted', 'price', p_price));
        return p_new;
      end if;
      raise exception 'correction_allowance_exhausted' using errcode = 'P0001',
        hint = 'this plan''s automatic QA corrections are used up for the month';
    end if;
  end if;

  -- 2. the one-time trial (free plan only; claimed on first use)
  if v_mode is null and v_trial is not null and _wallet_plan(p_payer) = 'free' then
    if v_acct.trial_claimed_at is null then
      perform _wallet_claim_trial(p_payer);
      select * into v_acct from billing_accounts where owner_id = p_payer for update;
    end if;
    if v_trial = 'images' and v_acct.trial_images > 0 then
      update billing_accounts set trial_images = trial_images - 1 where owner_id = p_payer;
      v_mode := 'trial'; v_tunit := 'images';
    elsif v_trial = 'images' and v_acct.trial_rerolls > 0 then
      update billing_accounts set trial_rerolls = trial_rerolls - 1 where owner_id = p_payer;
      v_mode := 'trial'; v_tunit := 'rerolls';
    elsif v_trial = 'blocks' and v_acct.trial_blocks > 0 then
      update billing_accounts set trial_blocks = trial_blocks - 1 where owner_id = p_payer;
      v_mode := 'trial'; v_tunit := 'blocks';
    end if;
  end if;

  -- 3. credits
  if v_mode is null then
    v_mode := 'credits';
    if not p_dry and (select status from rate_cards where version=p_price->>'rate_card_version') <> 'active' then
      raise exception 'pricing_not_active' using errcode='P0001';
    end if;
    if p_path = 'rpc' then
      -- the RPC holds the batch's total once every job is in
      update credit_reservations set pending_micro = pending_micro + v_price where id = p_res;
    else
      if p_res is not null then
        select * into v_r from credit_reservations where id = p_res for update;
        if not found or v_r.status <> 'held' or v_r.owner_id <> p_payer then p_res := null; end if;
      end if;
      if p_res is not null then
        v_room := v_r.held_micro - v_r.settled_micro - v_r.released_micro - v_r.pending_micro;
        if v_room < v_price then
          v_extra := v_price - greatest(v_room, 0);
          if v_r.approved_micro is not null
             and v_r.held_micro + v_extra > v_r.approved_micro
             and v_extra > v_acct.auto_approve_micro then
            raise exception 'approval_required' using errcode = 'P0001',
              detail = jsonb_build_object('need_micro', v_extra,
                                          'approved_micro', v_r.approved_micro)::text,
              hint = 'this work needs more credits than were approved for it';
          end if;
          perform _wallet_check_budgets(p_payer, p_new.project_id, p_new.episode_id, v_extra);
          perform _wallet_hold(p_res, v_extra);
        end if;
        update credit_reservations set pending_micro = pending_micro + v_price where id = p_res;
      else
        if v_price > v_acct.auto_approve_micro then
          raise exception 'approval_required' using errcode = 'P0001',
            detail = jsonb_build_object('need_micro', v_price,
                                        'auto_approve_micro', v_acct.auto_approve_micro)::text,
            hint = 'queue this through a quote so it can be approved';
        end if;
        insert into credit_reservations (owner_id, actor_id, project_id, episode_id, kind,
                                         approved_micro, rate_card_version, quote)
        values (p_payer, p_actor, p_new.project_id, p_new.episode_id, 'auto', v_price,
                p_price->>'rate_card_version', jsonb_build_object('items', jsonb_build_array(p_price)))
        returning id into p_res;
        perform _wallet_check_budgets(p_payer, p_new.project_id, p_new.episode_id, v_price);
        perform _wallet_hold(p_res, v_price);
        update credit_reservations set pending_micro = pending_micro + v_price where id = p_res;
      end if;
    end if;
  end if;

  insert into credit_charges (id, job_id, reservation_id, owner_id, actor_id, project_id, episode_id,
                              kind, model, operation, item_key, units, unit, price_micro, funding,
                              trial_unit, allowance, provenance, rate_card_version)
  values (v_charge, p_new.id, case when v_mode = 'credits' then p_res end, p_payer, p_actor,
          p_new.project_id, p_new.episode_id, p_new.kind, p_price->>'model', p_price->>'op',
          p_price->>'item_key', _num(p_price->>'units'), p_price->>'unit', v_price, v_mode,
          v_tunit, case when v_mode = 'included' then v_allow end, p_price->>'provenance',
          p_price->>'rate_card_version');

  p_new.reservation_id := p_res;
  v_free := jsonb_build_object(
    'mode', v_mode, 'charge_id', v_charge, 'reservation_id', p_res,
    'price_micro', v_price, 'credits', p_price->'credits', 'units', p_price->'units',
    'unit', p_price->'unit', 'item', p_price->'item_key', 'model', p_price->'model',
    'provenance', p_price->'provenance', 'rate_card_version', p_price->'rate_card_version',
    'trial_unit', v_tunit, 'allowance', case when v_mode = 'included' then v_allow end,
    'fanout_micro', p_price->'fanout_micro');
  p_new.payload := jsonb_set(coalesce(p_new.payload, '{}'::jsonb), '{billing}', v_free);
  return p_new;
end $$;

create or replace function _wallet_claim_trial(p_owner uuid) returns boolean
language plpgsql security definer set search_path = public as $$
declare v_sha text; v_t jsonb;
begin
  select encode(sha256(convert_to(lower(email), 'UTF8')), 'hex') into v_sha
    from auth.users where id = p_owner;
  perform _wallet_account(p_owner);
  if v_sha is not null then
    insert into billing_trial_claims (email_sha, owner_id) values (v_sha, p_owner)
    on conflict (email_sha) do nothing;
    if not found then
      update billing_accounts set trial_claimed_at = coalesce(trial_claimed_at, now())
       where owner_id = p_owner;
      return false;
    end if;
  end if;
  select meta->'trial' into v_t from billing_skus where sku = 'free';
  update billing_accounts
     set trial_claimed_at = now(),
         trial_images  = coalesce(_num(v_t->>'images'), 12),
         trial_rerolls = coalesce(_num(v_t->>'rerolls'), 4),
         trial_blocks  = coalesce(_num(v_t->>'blocks'), 2)
   where owner_id = p_owner and trial_claimed_at is null;
  return true;
end $$;

-- ====================================================== the jobs triggers ==
create or replace function jobs_wallet_gate() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_role  text := coalesce(auth.role(), '');
  v_uid   uuid := auth.uid();
  v_enq   uuid := _uuid_or_null(nullif(current_setting('qamba.enqueue', true), ''));
  v_dry   boolean := coalesce(current_setting('qamba.dry', true), '') = '1';
  v_hint  uuid;
  v_price jsonb;
  v_actor uuid;
  v_mode  text;
begin
  new.payload := coalesce(new.payload, '{}'::jsonb);
  -- Only the pod (service) or an operator may name a reservation to draw on.
  if v_role in ('service_role', '') then v_hint := _uuid_or_null(new.payload->>'reservation_id'); end if;
  new.payload := (new.payload - 'billing') - 'reservation_id';
  new.reservation_id := null;

  if new.status in ('done','error','canceled') then
    new.payload := jsonb_set(new.payload, '{billing}', '{"mode":"record"}'::jsonb);
    return new;
  end if;
  if new.owner_id is null then
    new.payload := jsonb_set(new.payload, '{billing}', '{"mode":"unowned"}'::jsonb);
    return new;
  end if;

  select actor_id into v_actor from credit_reservations where id = coalesce(v_enq, v_hint);
  v_actor := coalesce(v_uid, v_actor, new.owner_id);

  -- The studio's own work is not billed.
  if _wallet_admin(new.owner_id) or _wallet_admin(v_uid) then
    new.reservation_id := coalesce(v_enq, v_hint);
    new.payload := jsonb_set(new.payload, '{billing}', '{"mode":"studio"}'::jsonb);
    return new;
  end if;

  v_price := price_job(to_jsonb(new), new.owner_id);

  if v_price ? 'refusal' then
    if v_role = 'service_role' and v_price->>'refusal' = 'unknown_kind' then
      -- the pod's own new kinds are its business; say so and let it through
      new.payload := jsonb_set(new.payload, '{billing}',
        jsonb_build_object('mode', 'free', 'note', 'unpriced kind'));
      return new;
    end if;
    if v_dry then
      new.reservation_id := v_enq;
      new.payload := jsonb_set(new.payload, '{billing}',
        jsonb_build_object('mode', 'refused', 'refusal', v_price->>'refusal', 'price', v_price));
      return new;
    end if;
    raise exception '%', v_price->>'refusal' using errcode = 'P0001',
      detail = v_price::text, hint = coalesce(v_price->>'note', '');
  end if;

  -- A job that is free itself but makes its children spend (an episode launch,
  -- a plan that draws its own sheets) needs the same approval a paid one does:
  -- charged block by block instead, a whole episode would never be quoted.
  if (v_price->>'op' = 'free' or coalesce((v_price->>'price_micro')::bigint, 0) = 0)
     and not (coalesce((v_price->>'fanout_micro')::bigint, 0) > 0
              and v_enq is null and v_role = 'authenticated') then
    v_mode := case when new.lane = 'local' then 'local' else 'free' end;
    new.reservation_id := coalesce(v_enq, v_hint);
    new.payload := jsonb_set(new.payload, '{billing}', jsonb_build_object(
      'mode', v_mode, 'fanout_micro', v_price->'fanout_micro', 'note', v_price->'note',
      'rate_card_version', v_price->'rate_card_version'));
    return new;
  end if;

  if v_enq is null and not (v_price->>'op' = 'free') then
    if v_role = 'authenticated' then
      raise exception 'paid_job_requires_quote' using errcode = '42501',
        hint = 'studio cloud work is queued through enqueue_paid_jobs()';
    elsif v_role = 'anon' then
      raise exception 'not signed in' using errcode = '42501';
    elsif v_role = '' then
      new.payload := jsonb_set(new.payload, '{billing}', jsonb_build_object(
        'mode', 'operator', 'price', v_price));
      return new;
    end if;
  end if;

  if v_enq is null and v_role = 'authenticated' then
    raise exception 'paid_job_requires_quote' using errcode = '42501',
      hint = 'this job queues paid work of its own; queue it through enqueue_paid_jobs()';
  end if;

  return _wallet_charge(new, v_price, new.owner_id, v_actor, coalesce(v_enq, v_hint),
                        case when v_enq is not null then 'rpc' else 'service' end, v_dry);
end $$;

drop trigger if exists jobs_wallet_gate on jobs;
create trigger jobs_wallet_gate before insert on jobs
  for each row execute function jobs_wallet_gate();

-- A member may update their own LOCAL jobs (progress, status). They may not
-- rewrite what was charged or re-point a charged job at a dearer model.
create or replace function jobs_wallet_protect() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(auth.role(), '') = 'authenticated' and not is_admin() then
    if new.status is distinct from old.status and exists (
      select 1 from credit_charges where job_id=old.id
        and execution_started_at is not null and execution_result is null) then
      raise exception 'hosted execution is still pending; its server owns settlement'
        using errcode='42501';
    end if;
    if old.status in ('done','error','canceled') and new.status not in ('done','error','canceled') then
      raise exception 'a terminal billed job must be retried through a new quote'
        using errcode = '42501';
    end if;
    -- The stamp is the gate's, not the client's: a runner that rewrites the
    -- payload keeps it whether or not it copied it across.
    new.reservation_id := old.reservation_id;
    if old.payload ? 'billing' then
      new.payload := jsonb_set(coalesce(new.payload, '{}'::jsonb), '{billing}', old.payload->'billing');
    else
      new.payload := coalesce(new.payload, '{}'::jsonb) - 'billing';
    end if;
    if old.payload ? 'billing'
       and (new.payload - 'billing') is distinct from (old.payload - 'billing') then
      raise exception 'a charged job payload cannot be changed; request a new quote'
        using errcode = '42501';
    end if;
    if old.payload ? 'billing'
       and (new.model_id is distinct from old.model_id or new.kind is distinct from old.kind
            or new.lane is distinct from old.lane
            or new.owner_id is distinct from old.owner_id
            or new.project_id is distinct from old.project_id
            or new.episode_id is distinct from old.episode_id) then
      raise exception 'a charged job cannot be moved to another model, kind, lane, owner, project or episode'
        using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists jobs_wallet_protect on jobs;
create trigger jobs_wallet_protect before update on jobs
  for each row execute function jobs_wallet_protect();

create or replace function jobs_wallet_finalize() returns trigger
language plpgsql security definer set search_path = public as $$
declare c credit_charges; v_owner uuid;
begin
  if new.status is not distinct from old.status then return null; end if;
  if new.status not in ('done','error','canceled') then return null; end if;
  select * into c from credit_charges where job_id = new.id;
  if found and c.status = 'pending' then
    perform _wallet_account(c.owner_id);   -- account lock first, always
    if new.status = 'done' then
      perform _wallet_settle_charge(c.id);
    else
      perform _wallet_release_charge(c.id, case new.status when 'canceled' then 'canceled'
                                                         else 'the render failed' end);
    end if;
  end if;
  if new.reservation_id is not null then
    select owner_id into v_owner from credit_reservations where id = new.reservation_id;
    if v_owner is not null then
      perform _wallet_account(v_owner);
      perform _wallet_try_close(new.reservation_id);
    end if;
  end if;
  return null;
end $$;

drop trigger if exists jobs_wallet_finalize on jobs;
create trigger jobs_wallet_finalize after update of status on jobs
  for each row execute function jobs_wallet_finalize();

create or replace function jobs_wallet_forget() returns trigger
language plpgsql security definer set search_path = public as $$
declare c credit_charges;
begin
  select * into c from credit_charges where job_id = old.id;
  if found and c.status = 'pending' then
    perform _wallet_account(c.owner_id);
    perform _wallet_release_charge(c.id, 'job deleted');
  end if;
  if old.reservation_id is not null then perform _wallet_try_close(old.reservation_id); end if;
  return null;
end $$;

drop trigger if exists jobs_wallet_forget on jobs;
create trigger jobs_wallet_forget after delete on jobs
  for each row execute function jobs_wallet_forget();

-- ================================================ quote / reserve / enqueue ==
create or replace function _enqueue_core(p_project uuid, p_jobs jsonb, p_key text,
                                         p_max_micro bigint, p_dry boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid     uuid := auth.uid();
  v_owner   uuid;
  v_role    text;
  v_share   project_shares;
  v_exempt  boolean;
  v_acct    billing_accounts;
  v_res     uuid;
  v_prev    credit_reservations;
  v_item    jsonb;
  v_refs    jsonb := '{}'::jsonb;
  v_ids     uuid[] := '{}';
  v_jobs    jsonb := '[]'::jsonb;
  v_id      uuid;
  v_deps    uuid[];
  v_dep     text;
  v_row     jobs;
  v_lane    text;
  v_items   jsonb := '[]'::jsonb;
  v_refus   jsonb := '[]'::jsonb;
  v_charged bigint := 0;
  v_fan     bigint := 0;
  v_need    bigint;
  v_avail   bigint;
  v_trial   int := 0;
  v_incl    int := 0;
  v_sum     jsonb;
  v_pack    record;
  v_i       int := 0;
  v_episode uuid;
begin
  if v_uid is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  if jsonb_typeof(p_jobs) <> 'array' or jsonb_array_length(p_jobs) = 0 then
    raise exception 'p_jobs must be a non-empty array' using errcode = '22023';
  end if;
  if jsonb_array_length(p_jobs) > 500 then
    raise exception 'too many jobs in one batch (max 500)' using errcode = '22023';
  end if;

  select owner_id into v_owner from projects where id = p_project;
  if v_owner is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  if v_owner <> v_uid then
    select * into v_share from project_shares where project_id = p_project and user_id = v_uid;
    if not found or v_share.role <> 'editor' then
      raise exception 'you cannot queue work in this project' using errcode = '42501';
    end if;
  end if;
  v_exempt := _wallet_admin(v_owner) or _wallet_admin(v_uid);
  if not v_exempt and v_owner <> v_uid and not v_share.can_spend then
    raise exception 'spend_not_allowed' using errcode = '42501',
      hint = 'the project owner has not allowed you to spend their credits';
  end if;

  v_acct := _wallet_account(v_owner);   -- the payer's lock, held to the end

  -- One reservation has one episode budget. Do not silently drop that scope
  -- (or combine several episode ceilings into an unscoped project hold).
  select _uuid_or_null(x->>'episode_id') into v_episode
    from jsonb_array_elements(p_jobs) x limit 1;
  if exists (select 1 from jsonb_array_elements(p_jobs) x
              where _uuid_or_null(x->>'episode_id') is distinct from v_episode) then
    raise exception 'split batches by episode so each budget is enforced' using errcode = '22023';
  end if;

  if p_key is not null and not p_dry then
    select * into v_prev from credit_reservations
     where owner_id = v_owner and idempotency_key = p_key;
    if found then
      return coalesce(v_prev.quote, '{}'::jsonb) || jsonb_build_object('replayed', true,
        'reservation_id', v_prev.id);
    end if;
  end if;

  insert into credit_reservations (owner_id, actor_id, project_id, episode_id, kind, approved_micro,
                                   idempotency_key, rate_card_version)
  values (v_owner, v_uid, p_project, v_episode, 'jobs', p_max_micro, case when p_dry then null else p_key end,
          rate_card_version())
  returning id into v_res;

  perform set_config('qamba.enqueue', v_res::text, true);
  perform set_config('qamba.dry', case when p_dry then '1' else '' end, true);

  for v_item in select * from jsonb_array_elements(p_jobs) loop
    v_i := v_i + 1;
    v_lane := coalesce(v_item->>'lane', 'gpu');
    if v_lane not in ('gpu','cpu','api','llm','local') then
      raise exception 'job %: unknown lane %', v_i, v_lane using errcode = '22023';
    end if;
    if nullif(v_item->>'episode_id', '') is not null and not exists (
         select 1 from episodes where id = _uuid_or_null(v_item->>'episode_id')
                                  and project_id = p_project) then
      raise exception 'job %: episode is not in this project', v_i using errcode = '22023';
    end if;
    v_id := coalesce(_uuid_or_null(v_item->>'id'), gen_random_uuid());
    -- depends_on: uuids of existing jobs in this project, or earlier `ref`s in the batch
    v_deps := '{}';
    if jsonb_typeof(v_item->'depends_on') = 'array' then
      for v_dep in select * from jsonb_array_elements_text(v_item->'depends_on') loop
        if v_refs ? v_dep then
          v_deps := v_deps || (v_refs->>v_dep)::uuid;
        elsif _uuid_or_null(v_dep) = any (v_ids) then
          v_deps := v_deps || _uuid_or_null(v_dep);
        elsif exists (select 1 from jobs where id = _uuid_or_null(v_dep) and project_id = p_project) then
          v_deps := v_deps || _uuid_or_null(v_dep);
        else
          raise exception 'job %: depends_on % is not a job in this project or batch', v_i, v_dep
            using errcode = '22023';
        end if;
      end loop;
    end if;

    insert into jobs (id, kind, lane, model_id, payload, priority, depends_on, project_id,
                      episode_id, status)
    values (v_id, v_item->>'kind', v_lane, nullif(v_item->>'model_id', ''),
            coalesce(v_item->'payload', '{}'::jsonb),
            coalesce(_num(v_item->>'priority')::int, 50), v_deps, p_project,
            _uuid_or_null(v_item->>'episode_id'), 'queued')
    returning * into v_row;

    if v_item ? 'ref' then v_refs := v_refs || jsonb_build_object(v_item->>'ref', v_row.id); end if;
    v_ids := v_ids || v_row.id;
    v_jobs := v_jobs || jsonb_build_object('ref', v_item->'ref', 'id', v_row.id, 'kind', v_row.kind,
                                           'lane', v_row.lane, 'billing', v_row.payload->'billing');
    if v_row.payload #>> '{billing,mode}' = 'refused' then
      v_refus := v_refus || jsonb_build_object('index', v_i, 'kind', v_row.kind,
        'refusal', v_row.payload #>> '{billing,refusal}',
        'note', v_row.payload #>> '{billing,price,note}');
    else
      v_items := v_items || jsonb_build_object('index', v_i, 'kind', v_row.kind,
        'model', v_row.payload #>> '{billing,model}',
        'mode', v_row.payload #>> '{billing,mode}',
        'credits', v_row.payload #> '{billing,credits}',
        'units', v_row.payload #> '{billing,units}', 'unit', v_row.payload #> '{billing,unit}',
        'provenance', v_row.payload #> '{billing,provenance}');
      if v_row.payload #>> '{billing,mode}' = 'credits' then
        v_charged := v_charged + coalesce((v_row.payload #>> '{billing,price_micro}')::bigint, 0);
      elsif v_row.payload #>> '{billing,mode}' = 'trial' then v_trial := v_trial + 1;
      elsif v_row.payload #>> '{billing,mode}' = 'included' then v_incl := v_incl + 1;
      end if;
      v_fan := v_fan + coalesce((v_row.payload #>> '{billing,fanout_micro}')::bigint, 0);
    end if;
  end loop;

  perform set_config('qamba.enqueue', '', true);
  perform set_config('qamba.dry', '', true);

  v_need := v_charged + v_fan;
  update credit_reservations set fanout_micro = v_fan where id = v_res;
  v_avail := greatest(_wallet_available(v_owner), 0);
  select * into v_pack from billing_skus
   where kind = 'pack' and status <> 'retired' and credits::bigint * 1000000 >= v_need - v_avail
   order by credits limit 1;

  v_sum := jsonb_build_object(
    'reservation_id', case when p_dry then null else v_res end,
    'exempt', v_exempt,
    'items', v_items, 'refusals', v_refus,
    'charged_micro', v_charged, 'fanout_micro', v_fan, 'total_micro', v_need,
    'available_micro', v_avail,
    'shortfall_micro', greatest(0, v_need - v_avail),
    'auto_approve_micro', v_acct.auto_approve_micro,
    'needs_approval', (not v_exempt) and v_need > v_acct.auto_approve_micro,
    'trial_jobs', v_trial, 'included_jobs', v_incl,
    'suggested_pack', case when v_need > v_avail and v_pack.sku is not null
                           then jsonb_build_object('sku', v_pack.sku, 'credits', v_pack.credits,
                                                   'price_usd', v_pack.price_usd) end,
    'rate_card_version', rate_card_version(),
    'rate_card_status', (select status from rate_cards where version = rate_card_version()),
    'job_ids', to_jsonb(v_ids), 'jobs', v_jobs);

  if p_dry then return v_sum; end if;

  if jsonb_array_length(v_refus) > 0 then
    raise exception 'refused' using errcode = 'P0001', detail = v_sum::text,
      hint = 'one or more jobs cannot be queued';
  end if;
  if not v_exempt and v_need > 0 then
    if (select status from rate_cards where version=rate_card_version()) <> 'active' then
      raise exception 'pricing_not_active' using errcode='P0001', detail=v_sum::text,
        hint='draft rate cards may be quoted but cannot charge customers';
    end if;
    if p_max_micro is not null and v_need > p_max_micro then
      raise exception 'quote_exceeds_approval' using errcode = 'P0001', detail = v_sum::text;
    end if;
    if p_max_micro is null and v_need > v_acct.auto_approve_micro then
      raise exception 'approval_required' using errcode = 'P0001', detail = v_sum::text;
    end if;
    begin
      perform _wallet_check_budgets(v_owner, p_project, v_episode, v_need);
      perform _wallet_hold(v_res, v_need);
    exception when sqlstate 'P0001' then
      declare m text; d text;
      begin
        get stacked diagnostics m = message_text, d = pg_exception_detail;
        raise exception '%', m using errcode = 'P0001',
          detail = (v_sum || coalesce(_jsonb_or_null(d), '{}'::jsonb))::text;
      end;
    end;
  end if;
  if v_exempt or v_need = 0 then
    -- nothing held; the reservation is only a label for the batch
    update credit_reservations set approved_micro = coalesce(approved_micro, 0) where id = v_res;
  end if;
  v_sum := v_sum || jsonb_build_object('held_micro',
             (select held_micro from credit_reservations where id = v_res));
  update credit_reservations set quote = v_sum where id = v_res;
  -- a batch whose jobs are all already terminal/free closes at once
  perform _wallet_try_close(v_res);
  return v_sum;
end $$;

create or replace function _jsonb_or_null(p text) returns jsonb
language plpgsql immutable as $$
begin
  return p::jsonb;
exception when others then
  return null;
end $$;

-- The ONLY way a member queues paid studio-cloud work: quote, check, hold and
-- insert in one transaction. p_max_micro is what the member approved; null
-- means "within my auto-approve limit".
create or replace function enqueue_paid_jobs(p_project uuid, p_jobs jsonb,
                                             p_idempotency_key text default null,
                                             p_max_micro bigint default null) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  return _enqueue_core(p_project, p_jobs, p_idempotency_key, p_max_micro, false);
end $$;

-- The same path, rolled back: what the batch would cost and whether it fits.
create or replace function quote_jobs(p_project uuid, p_jobs jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v jsonb;
begin
  begin
    v := _enqueue_core(p_project, p_jobs, null, null, true);
    raise exception using errcode = 'QW001', message = 'quote rollback';
  exception when sqlstate 'QW001' then
    null;   -- every write the dry run made is undone; v survives
  end;
  return v;
end $$;

-- ============================================================ LLM turns ====
-- Service-only, one-shot execution gate for hosted images. An uncertain
-- timeout never authorizes a second provider call under the same charge.
create or replace function wallet_begin_hosted(p_job uuid, p_actor uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j jobs; c credit_charges;
begin
  select * into j from jobs where id=p_job for update;
  if not found or j.kind <> 'image_gen' or j.lane <> 'local' then
    raise exception 'not a hosted image job' using errcode='42501';
  end if;
  if j.owner_id <> p_actor and not exists (
    select 1 from project_shares where project_id=j.project_id and user_id=p_actor
      and role='editor' and can_spend) then
    raise exception 'spend_not_allowed' using errcode='42501';
  end if;
  select * into c from credit_charges where job_id=j.id for update;
  if not found or c.owner_id <> j.owner_id then
    raise exception 'no wallet authorization' using errcode='42501';
  end if;
  if c.execution_result is not null then
    return jsonb_build_object('replayed',true,'result',c.execution_result);
  end if;
  if c.status <> 'pending' or j.status not in ('queued','running') or j.cancel_requested then
    raise exception 'job no longer payable' using errcode='42501';
  end if;
  if c.execution_started_at is not null then
    raise exception 'hosted_execution_uncertain' using errcode='P0001';
  end if;
  update credit_charges set execution_started_at=now() where id=c.id;
  return jsonb_build_object('replayed',false);
end $$;

create or replace function wallet_finish_hosted(p_job uuid, p_result jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare c credit_charges;
begin
  perform 1 from jobs where id=p_job for update;
  select * into c from credit_charges where job_id=p_job for update;
  if not found or c.execution_started_at is null then
    raise exception 'hosted execution not started' using errcode='42501';
  end if;
  if c.execution_result is not null then return; end if;
  update credit_charges set execution_result=p_result where id=c.id;
  update jobs set status=case when p_result ? 'b2_key' then 'done' else 'error' end
    where id=p_job;
end $$;

revoke all on function wallet_begin_hosted(uuid,uuid), wallet_finish_hosted(uuid,jsonb) from public,anon,authenticated;
grant execute on function wallet_begin_hosted(uuid,uuid), wallet_finish_hosted(uuid,jsonb) to service_role;

create or replace function _llm_micro(p_version text, p_model text, p_in bigint, p_out bigint,
                                      p_cached bigint, p_write bigint) returns bigint
language plpgsql stable security definer set search_path = public as $$
declare i rate_card_items; c rate_cards; usd numeric;
begin
  select * into c from rate_cards where version = p_version;
  select * into i from _rate_item(p_version, 'reasoning', 'chat', p_model);
  if i.item_key is null then return null; end if;
  usd := (greatest(coalesce(p_in, 0) - coalesce(p_cached, 0) - coalesce(p_write, 0), 0)
            * coalesce(_num(i.meta->>'in'), 0)
          + coalesce(p_cached, 0) * coalesce(_num(i.meta->>'cache_read'), _num(i.meta->>'in') * 0.1, 0)
          + coalesce(p_write, 0) * coalesce(_num(i.meta->>'cache_write'), _num(i.meta->>'in') * 1.25, 0)
          + coalesce(p_out, 0) * coalesce(_num(i.meta->>'out'), 0)) / 1000000.0;
  return ceil(usd * c.credits_per_usd * c.supply_markup * 1000000)::bigint;
end $$;

create or replace function wallet_reserve_llm(p_owner uuid, p_actor uuid, p_project uuid,
                                              p_model text, p_max_in int, p_max_out int,
                                              p_idempotency_key text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_ver text := rate_card_version();
  v_item rate_card_items;
  v_max bigint; v_res uuid; v_prev credit_reservations; v_used int; v_lim int;
  v_period date := date_trunc('month', now())::date;
begin
  if _wallet_admin(p_owner) or _wallet_admin(p_actor) then
    return jsonb_build_object('exempt', true);
  end if;
  perform _wallet_account(p_owner);
  if p_idempotency_key is not null then
    select * into v_prev from credit_reservations
     where owner_id = p_owner and idempotency_key = p_idempotency_key;
    if found then
      return jsonb_build_object('reservation_id', v_prev.id, 'max_micro', v_prev.held_micro,
                                'replayed', true);
    end if;
  end if;
  select * into v_item from _rate_item(v_ver, 'reasoning', 'chat', p_model);
  if v_item.item_key is null then
    raise exception 'unpriced' using errcode = 'P0001',
      hint = format('%s has no price on the rate card', p_model);
  end if;
  if v_item.allowance is not null then
    v_lim := _allowance_limit(p_owner, v_item.allowance);
    select coalesce(max(used), 0) into v_used from billing_usage
     where owner_id = p_owner and period = v_period and key = v_item.allowance;
    if v_used < v_lim then
      insert into billing_usage (owner_id, period, key, used) values (p_owner, v_period, v_item.allowance, 1)
      on conflict (owner_id, period, key) do update set used = billing_usage.used + 1;
      return jsonb_build_object('included', true, 'allowance', v_item.allowance,
                                'used', v_used + 1, 'limit', v_lim);
    end if;
  end if;
  v_max := _llm_micro(v_ver, p_model, p_max_in, p_max_out, 0, 0);
  if (select status from rate_cards where version=v_ver) <> 'active' then
    raise exception 'pricing_not_active' using errcode='P0001';
  end if;
  insert into credit_reservations (owner_id, actor_id, project_id, kind, approved_micro,
                                   idempotency_key, rate_card_version, expires_at, meta)
  values (p_owner, coalesce(p_actor, p_owner), p_project, 'llm', v_max, p_idempotency_key, v_ver,
          now() + interval '1 hour', jsonb_build_object('model', p_model))
  returning id into v_res;
  perform _wallet_check_budgets(p_owner, p_project, null, v_max);
  perform _wallet_hold(v_res, v_max);
  return jsonb_build_object('reservation_id', v_res, 'max_micro', v_max);
end $$;

create or replace function wallet_settle_llm(p_reservation uuid, p_tokens_in int, p_tokens_out int,
                                             p_cached_in int default 0, p_cache_write int default 0,
                                             p_cost_usd numeric default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r credit_reservations; v_actual bigint; v_card rate_cards; v_charge uuid;
begin
  select * into r from credit_reservations where id = p_reservation;
  if not found or r.kind <> 'llm' then
    raise exception 'no such LLM reservation' using errcode = 'P0002';
  end if;
  perform _wallet_account(r.owner_id);
  select * into r from credit_reservations where id = p_reservation for update;
  if r.status <> 'held' then
    return jsonb_build_object('reservation_id', r.id, 'settled_micro', r.settled_micro,
                              'already', r.status);
  end if;
  select * into v_card from rate_cards where version = r.rate_card_version;
  if p_cost_usd is not null and p_cost_usd > 0 then
    v_actual := ceil(p_cost_usd * v_card.credits_per_usd * v_card.supply_markup * 1000000)::bigint;
  else
    v_actual := coalesce(_llm_micro(r.rate_card_version, r.meta->>'model', p_tokens_in,
                                    p_tokens_out, p_cached_in, p_cache_write), 0);
  end if;
  v_actual := least(v_actual, r.held_micro);
  insert into credit_charges (owner_id, actor_id, project_id, reservation_id, kind, model,
                              operation, item_key, units, unit, price_micro, funding, status,
                              settled_micro, provenance, rate_card_version, settled_at)
  values (r.owner_id, r.actor_id, r.project_id, r.id, 'chat', r.meta->>'model', 'reasoning',
          'chat', coalesce(p_tokens_in, 0) + coalesce(p_tokens_out, 0), 'tokens', v_actual,
          'credits', 'settled', v_actual, 'tokens', r.rate_card_version, now())
  returning id into v_charge;
  if v_actual > 0 then
    perform _wallet_consume(r.id, v_actual);
    update credit_reservations set settled_micro = settled_micro + v_actual where id = r.id;
    insert into credit_ledger (owner_id, actor_id, project_id, entry, delta_reserved_micro,
                               amount_micro, reservation_id, charge_id, note)
    values (r.owner_id, r.actor_id, r.project_id, 'settle', -v_actual, v_actual, r.id, v_charge,
            coalesce(r.meta->>'model', 'chat'));
  end if;
  update credit_reservations set expires_at = now() where id = r.id;
  perform _wallet_try_close(r.id);
  return jsonb_build_object('reservation_id', r.id, 'settled_micro', v_actual,
                            'released_micro', r.held_micro - v_actual);
end $$;

-- ================================================== grants and Stripe sync ==
create or replace function wallet_grant(p_owner uuid, p_source text, p_sku text, p_amount_micro bigint,
                                        p_expires_at timestamptz default null,
                                        p_external_ref text default null,
                                        p_period_start timestamptz default null,
                                        p_period_end timestamptz default null,
                                        p_note text default null,
                                        p_created_by uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_acct billing_accounts; v_pay bigint; g record;
begin
  if p_external_ref is not null then
    select id into v_id from credit_grants where source = p_source and external_ref = p_external_ref;
    if found then return v_id; end if;
  end if;
  v_acct := _wallet_account(p_owner);
  -- no rollover: a new subscription period's credits replace the last period's
  if p_source = 'subscription' then
    for g in select * from credit_grants
              where owner_id = p_owner and source = 'subscription' and status = 'active' for update loop
      update credit_grants set status = 'expired', expires_at = least(coalesce(expires_at, now()), now())
       where id = g.id;
      if g.remaining_micro > 0 then
        insert into credit_ledger (owner_id, entry, delta_available_micro, amount_micro, grant_id,
                                   source, note)
        values (p_owner, 'expire', -g.remaining_micro, g.remaining_micro, g.id, 'subscription',
                'the plan''s credits renew without rollover');
        update credit_grants set remaining_micro = 0 where id = g.id;
      end if;
    end loop;
  end if;
  insert into credit_grants (owner_id, source, sku, amount_micro, remaining_micro, expires_at,
                             period_start, period_end, external_ref, note, created_by)
  values (p_owner, p_source, p_sku, p_amount_micro, p_amount_micro, p_expires_at, p_period_start,
          p_period_end, p_external_ref, p_note, p_created_by)
  returning id into v_id;
  insert into credit_ledger (owner_id, actor_id, entry, delta_available_micro, amount_micro, grant_id,
                             source, note, idempotency_key)
  values (p_owner, p_created_by, 'grant', p_amount_micro, p_amount_micro, v_id, p_source, p_note,
          case when p_external_ref is not null then 'grant:' || p_source || ':' || p_external_ref end);
  -- debt (a refund clawed back after the credits were spent) is paid first
  if v_acct.debt_micro > 0 then
    v_pay := least(v_acct.debt_micro, p_amount_micro);
    update credit_grants set remaining_micro = remaining_micro - v_pay where id = v_id;
    update billing_accounts set debt_micro = debt_micro - v_pay where owner_id = p_owner;
    insert into credit_ledger (owner_id, entry, amount_micro, grant_id, note)
    values (p_owner, 'debt', v_pay, v_id, 'paid off an earlier refund');
  end if;
  return v_id;
end $$;

create or replace function wallet_revoke_grant(p_source text, p_external_ref text,
                                               p_amount_micro bigint default null,
                                               p_idempotency_key text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare g credit_grants; v_take bigint; v_from bigint; v_debt bigint;
begin
  if p_idempotency_key is not null and exists (select 1 from credit_ledger
                                                 where idempotency_key = p_idempotency_key) then
    return jsonb_build_object('replayed', true);
  end if;
  select * into g from credit_grants where source = p_source and external_ref = p_external_ref;
  if not found then return jsonb_build_object('found', false); end if;
  perform _wallet_account(g.owner_id);
  select * into g from credit_grants where id = g.id for update;
  v_take := least(coalesce(p_amount_micro, g.amount_micro), g.amount_micro);
  v_from := least(v_take, g.remaining_micro);
  v_debt := v_take - v_from;
  update credit_grants set remaining_micro = remaining_micro - v_from,
         status = case when v_take >= g.amount_micro then 'revoked' else status end
   where id = g.id;
  if v_debt > 0 then
    update billing_accounts set debt_micro = debt_micro + v_debt where owner_id = g.owner_id;
  end if;
  insert into credit_ledger (owner_id, entry, delta_available_micro, amount_micro, grant_id, source,
                             note, idempotency_key)
  values (g.owner_id, 'revoke', -v_take, v_take, g.id, p_source,
          case when v_debt > 0 then format('%s credits were already spent and are owed', v_debt / 1000000) end,
          p_idempotency_key);
  return jsonb_build_object('found', true, 'revoked_micro', v_take, 'debt_micro', v_debt);
end $$;

-- Mirror a Stripe subscription onto the account (and the entitlement column
-- the desktop build reads). Stale events are ignored by their own timestamp.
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
             plan_until = (p_state->>'current_period_end')::timestamptz + interval '3 days',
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

-- ================================================================ sweeper ==
create or replace function wallet_sweep() returns jsonb
language plpgsql security definer set search_path = public as $$
declare g record; r record; n_exp int := 0; n_llm int := 0; n_res int := 0;
begin
  for g in select * from credit_grants
            where status = 'active' and expires_at is not null and expires_at <= now()
            for update skip locked loop
    if g.remaining_micro > 0 then
      insert into credit_ledger (owner_id, entry, delta_available_micro, amount_micro, grant_id, source)
      values (g.owner_id, 'expire', -g.remaining_micro, g.remaining_micro, g.id, g.source);
    end if;
    update credit_grants set status = 'expired', remaining_micro = 0 where id = g.id;
    n_exp := n_exp + 1;
  end loop;
  for r in select id, owner_id, kind from credit_reservations
            where status = 'held'
              and ((kind = 'llm' and expires_at < now())
                or (kind <> 'llm' and created_at < now() - interval '10 minutes'
                    and not exists (select 1 from jobs j where j.reservation_id = credit_reservations.id
                                                          and j.status in ('queued','running')))) loop
    perform _wallet_account(r.owner_id);
    perform _wallet_try_close(r.id);
    if r.kind = 'llm' then n_llm := n_llm + 1; else n_res := n_res + 1; end if;
  end loop;
  return jsonb_build_object('expired_grants', n_exp, 'closed_llm', n_llm, 'closed_reservations', n_res);
end $$;

do $$
begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid) from cron.job where jobname = 'qamba-wallet-sweep';
  perform cron.schedule('qamba-wallet-sweep', '*/15 * * * *', 'select public.wallet_sweep()');
exception when others then
  raise notice 'pg_cron unavailable (%); wallet_sweep() must be called by the worker', sqlerrm;
end $$;

-- ========================================================= member RPCs =====
create or replace function wallet_summary(p_project uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_owner uuid := v_uid;
  a billing_accounts;
  v_ver text := rate_card_version();
  v_allow jsonb := '{}'::jsonb;
  k text;
  v_share project_shares;
  v_pb jsonb;
begin
  if v_uid is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if p_project is not null then
    select owner_id into v_owner from projects where id = p_project;
    if v_owner is null then v_owner := v_uid; end if;
    if v_owner <> v_uid and not _wallet_admin(v_uid) then
      select * into v_share from project_shares where project_id = p_project and user_id = v_uid;
      if not found then v_owner := v_uid; end if;
    end if;
  end if;
  insert into billing_accounts (owner_id) values (v_owner) on conflict do nothing;
  select * into a from billing_accounts where owner_id = v_owner;
  foreach k in array array['planning','qa_corrections','chat_standard'] loop
    v_allow := v_allow || jsonb_build_object(k, jsonb_build_object(
      'limit', _allowance_limit(v_owner, k),
      'used', coalesce((select used from billing_usage where owner_id = v_owner and key = k
                          and period = date_trunc('month', now())::date), 0)));
  end loop;
  if p_project is not null then
    select jsonb_build_object('limit_credits', b.limit_micro / 1000000.0,
             'used_credits', coalesce((select sum(held_micro - released_micro) from credit_reservations
                                        where project_id = p_project), 0) / 1000000.0)
      into v_pb from credit_budgets b where b.project_id = p_project and b.episode_id is null;
  end if;
  return jsonb_build_object(
    'owner_id', v_owner, 'payer_is_you', v_owner = v_uid,
    'exempt', _wallet_admin(v_owner) or _wallet_admin(v_uid),
    'can_spend', v_owner = v_uid or _wallet_admin(v_uid) or coalesce(v_share.can_spend, false),
    'available_credits', case when v_owner = v_uid or _wallet_admin(v_uid)
                              then greatest(_wallet_available(v_owner), 0) / 1000000.0 end,
    'reserved_credits', case when v_owner = v_uid or _wallet_admin(v_uid)
                             then (select coalesce(sum(held_micro - settled_micro - released_micro), 0)
                                     from credit_reservations
                                    where owner_id = v_owner and status = 'held') / 1000000.0 end,
    'debt_credits', a.debt_micro / 1000000.0,
    'plan', _wallet_plan(v_owner), 'credit_level', a.credit_level, 'status', a.status,
    'period_end', a.current_period_end, 'cancel_at_period_end', a.cancel_at_period_end,
    'pending_plan', a.pending_plan, 'pending_level', a.pending_level,
    'trial', jsonb_build_object('claimed', a.trial_claimed_at is not null,
               'images', a.trial_images, 'rerolls', a.trial_rerolls, 'blocks', a.trial_blocks),
    'allowances', v_allow,
    'auto_approve_credits', a.auto_approve_micro / 1000000.0,
    'monthly_budget_credits', a.monthly_budget_micro / 1000000.0,
    'spent_this_month_credits', (select coalesce(sum(held_micro - released_micro), 0)
                                   from credit_reservations where owner_id = v_owner
                                    and created_at >= date_trunc('month', now())) / 1000000.0,
    'auto_recharge', a.auto_recharge,
    'project_budget', v_pb,
    'rate_card', jsonb_build_object('version', v_ver,
                   'status', (select status from rate_cards where version = v_ver)),
    'grants', (select coalesce(jsonb_agg(jsonb_build_object('source', source, 'sku', sku,
                 'remaining_credits', remaining_micro / 1000000.0, 'expires_at', expires_at)
                 order by expires_at nulls last), '[]'::jsonb)
                 from credit_grants where owner_id = v_owner and status = 'active' and remaining_micro > 0
                   and (v_owner = v_uid or _wallet_admin(v_uid))));
end $$;

create or replace function claim_trial() returns jsonb
language plpgsql security definer set search_path = public as $$
declare ok boolean;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if _wallet_plan(auth.uid()) <> 'free' then
    return jsonb_build_object('claimed', false, 'reason', 'the trial is for the free plan');
  end if;
  if exists (select 1 from billing_accounts where owner_id = auth.uid() and trial_claimed_at is not null) then
    return jsonb_build_object('claimed', false, 'reason', 'already claimed');
  end if;
  ok := _wallet_claim_trial(auth.uid());
  return jsonb_build_object('claimed', ok,
    'reason', case when not ok then 'a trial was already used with this email address' end);
end $$;

create or replace function set_project_budget(p_project uuid, p_limit_credits numeric,
                                              p_episode uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from projects where id = p_project and owner_id = auth.uid()) and not is_admin() then
    raise exception 'only the project owner can set its budget' using errcode = '42501';
  end if;
  if p_episode is not null and not exists (select 1 from episodes where id = p_episode and project_id = p_project) then
    raise exception 'episode is not in this project' using errcode = '22023';
  end if;
  if p_limit_credits is null then
    delete from credit_budgets where project_id = p_project and episode_id is not distinct from p_episode;
    return jsonb_build_object('cleared', true);
  end if;
  if p_limit_credits < 0 then raise exception 'a budget cannot be negative' using errcode = '22023'; end if;
  insert into credit_budgets (project_id, episode_id, limit_micro, set_by)
  values (p_project, p_episode, (p_limit_credits * 1000000)::bigint, auth.uid())
  on conflict (project_id, coalesce(episode_id, '00000000-0000-0000-0000-000000000000'::uuid))
  do update set limit_micro = excluded.limit_micro, set_by = excluded.set_by, updated_at = now();
  return jsonb_build_object('limit_credits', p_limit_credits);
end $$;

create or replace function set_billing_prefs(p_auto_approve_credits numeric default null,
                                             p_monthly_budget_credits numeric default null,
                                             p_clear_monthly_budget boolean default false,
                                             p_auto_recharge boolean default null) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  perform _wallet_account(auth.uid());
  update billing_accounts set
    auto_approve_micro = case when p_auto_approve_credits is null then auto_approve_micro
                             else (greatest(p_auto_approve_credits, 0) * 1000000)::bigint end,
    monthly_budget_micro = case when p_clear_monthly_budget then null
                                when p_monthly_budget_credits is null then monthly_budget_micro
                                else (greatest(p_monthly_budget_credits, 0) * 1000000)::bigint end,
    auto_recharge = coalesce(p_auto_recharge, auto_recharge),
    updated_at = now()
   where owner_id = auth.uid();
  return wallet_summary(null);
end $$;

create or replace function set_share_spend(p_project uuid, p_user uuid, p_can_spend boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from projects where id = p_project and owner_id = auth.uid()) and not is_admin() then
    raise exception 'only the project owner can let a collaborator spend' using errcode = '42501';
  end if;
  update project_shares set can_spend = coalesce(p_can_spend, false)
   where project_id = p_project and user_id = p_user;
  if not found then raise exception 'that person is not on this project' using errcode = 'P0002'; end if;
  return jsonb_build_object('can_spend', coalesce(p_can_spend, false));
end $$;

create or replace function admin_grant_credits(p_owner uuid, p_credits numeric, p_note text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare v uuid;
begin
  if not is_admin() then raise exception 'admins only' using errcode = '42501'; end if;
  if p_credits is null or p_credits <= 0 then raise exception 'credits must be positive' using errcode = '22023'; end if;
  v := wallet_grant(p_owner, 'adjustment', null, (p_credits * 1000000)::bigint, null, null, null, null,
                    coalesce(p_note, 'granted by an admin'), auth.uid());
  return jsonb_build_object('grant_id', v, 'credits', p_credits);
end $$;

-- ============================================================= privileges ==
do $$
declare f text;
begin
  foreach f in array array[
    '_uuid_or_null(text)', '_num(text)', '_jtrue(jsonb)', '_glob(text,text)', '_res_tier(jsonb)',
    '_wallet_admin(uuid)', '_rate_item(text,text,text,text,text)', '_wallet_account(uuid)',
    '_wallet_available(uuid)', '_wallet_plan(uuid)', '_allowance_limit(uuid,text)',
    'price_job(jsonb,uuid)', '_wallet_hold(uuid,bigint)', '_wallet_consume(uuid,bigint)',
    '_wallet_return(uuid,bigint,uuid,uuid,text)', '_wallet_check_budgets(uuid,uuid,uuid,bigint)',
    '_wallet_try_close(uuid)', '_wallet_settle_charge(uuid)', '_wallet_release_charge(uuid,text)',
    '_wallet_charge(jobs,jsonb,uuid,uuid,uuid,text,boolean)', '_wallet_claim_trial(uuid)',
    'jobs_wallet_gate()', 'jobs_wallet_protect()', 'jobs_wallet_finalize()', 'jobs_wallet_forget()',
    '_enqueue_core(uuid,jsonb,text,bigint,boolean)', '_jsonb_or_null(text)',
    '_llm_micro(text,text,bigint,bigint,bigint,bigint)',
    'wallet_reserve_llm(uuid,uuid,uuid,text,int,int,text)',
    'wallet_settle_llm(uuid,int,int,int,int,numeric)',
    'wallet_grant(uuid,text,text,bigint,timestamptz,text,timestamptz,timestamptz,text,uuid)',
    'wallet_revoke_grant(text,text,bigint,text)', 'billing_apply_subscription(uuid,jsonb)',
    'wallet_sweep()'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
  end loop;
  foreach f in array array[
    'price_job(jsonb,uuid)', 'wallet_reserve_llm(uuid,uuid,uuid,text,int,int,text)',
    'wallet_settle_llm(uuid,int,int,int,int,numeric)',
    'wallet_grant(uuid,text,text,bigint,timestamptz,text,timestamptz,timestamptz,text,uuid)',
    'wallet_revoke_grant(text,text,bigint,text)', 'billing_apply_subscription(uuid,jsonb)',
    'wallet_sweep()'] loop
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
  foreach f in array array[
    'enqueue_paid_jobs(uuid,jsonb,text,bigint)', 'quote_jobs(uuid,jsonb)', 'wallet_summary(uuid)',
    'claim_trial()', 'set_project_budget(uuid,numeric,uuid)',
    'set_billing_prefs(numeric,numeric,boolean,boolean)', 'set_share_spend(uuid,uuid,boolean)',
    'admin_grant_credits(uuid,numeric,text)', 'rate_card_version()'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated, service_role', f);
  end loop;
end $$;

-- A member claiming pod jobs would be a way to take work off the studio's
-- queue; only the pod (service role) claims.
revoke execute on function claim_next_job(text[], text) from public, anon, authenticated;
grant execute on function claim_next_job(text[], text) to service_role;
