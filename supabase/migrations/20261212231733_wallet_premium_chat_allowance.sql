-- Paid plans include a monthly bucket of PREMIUM CHAT CREDITS.
--
-- WHY. The plan's chat allowance (chat_standard) covers the standard models
-- only. Every premium model was charged in credits on every plan, so a paid
-- plan included no premium chat at all.
--
-- WHAT. A new allowance key, chat_premium, sized per plan in CREDITS
-- (billing_skus.meta.allowances.chat_premium). It resets each calendar month
-- (UTC) with no rollover, like every other allowance, and is usable only on
-- the chat price rows tagged chat_premium. The sizes and the tagged rows are
-- data, in 20261212231743_rate_card_premium_chat_allowance.sql; with neither,
-- these functions behave exactly as before.
--
-- WHY CREDITS AND NOT A CALL COUNT. chat_standard counts calls, which is fine
-- when a call costs under a credit. A premium call's cost varies more than
-- tenfold with its tokens, so the bucket is metered at the same token prices
-- a credit charge would be. billing_usage.used holds MICRO-CREDITS for this
-- key (and a call count for the others), which is why the column becomes
-- bigint: a few thousand credits is past the integer range in micro-credits.
--
-- HOW A CALL IS FUNDED. From the bucket or from credits, never both:
--   quote    the bucket covers a call when what is left is at least the
--            call's estimated hold; otherwise the call is quoted in credits
--            exactly as before.
--   reserve  the hold is taken from the bucket (so parallel calls cannot both
--            spend the same remainder).
--   settle   the bucket is charged actual usage, capped at the call's
--            ceiling; the difference from the hold is returned or taken.
--   release  a failed or unverified call returns its hold to the bucket.
-- The last covered call of a month may take the bucket below zero by at most
-- (ceiling - hold), which is under one hold; that is the studio's cost.
--
-- OLDER APP BUILDS. A covered call answers included=true with a zero price,
-- which every build already runs without asking. An uncovered call answers
-- with no allowance at all, so an older build words it as an ordinary credit
-- call rather than as "your standard chats are used up". The bucket's state
-- rides in a new `premium` object that only newer builds read.
--
-- Rollback: scripts/wallet_testbed/rollback_20261212231733.sql.

alter table billing_usage alter column used type bigint;

alter table rate_card_items drop constraint if exists rate_card_items_allowance_check;
alter table rate_card_items add constraint rate_card_items_allowance_check
  check (allowance in ('planning','qa_corrections','chat_standard','chat_premium'));

create or replace function wallet_quote_llm(p_actor uuid,p_project uuid,p_model text,p_max_in int,p_max_out int)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare own uuid; v text; i rate_card_items; card rate_cards; used_n bigint; lim bigint; mx bigint;
        hold bigint; ceil_micro bigint; rate_in numeric; per_usd numeric;
        exempt boolean; incl boolean; prem boolean; lim_micro bigint := 0; prem_state jsonb;
begin
  own:=_wallet_llm_scope(p_actor,p_project);
  if p_max_in is null or p_max_out is null or p_max_in<1 or p_max_out<1 or p_max_out>8192 then
    raise exception 'invalid_llm_token_bounds' using errcode='22023';
  end if;
  v:=rate_card_version(); i:=_wallet_llm_rate(v,p_model);
  -- One ceiling for every priced model, matching cloud-llm's CLOUD_INPUT_LIMIT.
  -- The bound is the edge's BYTE count (an upper bound on tokens); the edge
  -- refuses any model whose supplier price changes at or below this many tokens.
  if p_max_in>131072 then
    raise exception 'invalid_llm_token_bounds' using errcode='22023';
  end if;
  select * into card from rate_cards where version=v;
  per_usd:=card.credits_per_usd*card.supply_markup*1000000;
  -- The supplier's own worst case (a 1-hour cache write of the whole input).
  -- Settlement never bills that rate; this stays as the studio's supply bound.
  mx:=ceil((p_max_in*greatest(_num(i.meta->>'in'),coalesce(_num(i.meta->>'cache_write'),0),
       coalesce(_num(i.meta->>'cache_write_1h'),0))+p_max_out*_num(i.meta->>'out'))
       /1000000.0*per_usd)::bigint;
  -- The dearest rate wallet_settle_llm can bill for an input token.
  rate_in:=greatest(_num(i.meta->>'in'),coalesce(_num(i.meta->>'cache_write'),0));
  ceil_micro:=ceil((p_max_in*rate_in+p_max_out*_num(i.meta->>'out'))/1000000.0*per_usd)::bigint;
  -- Half the byte bound: real requests measure 0.17-0.25 tokens per byte.
  hold:=ceil((ceil(p_max_in/2.0)*rate_in+p_max_out*_num(i.meta->>'out'))/1000000.0*per_usd)::bigint;
  exempt:=_wallet_admin(own) or _wallet_admin(p_actor);
  prem:=i.allowance='chat_premium';
  lim:=coalesce(_allowance_limit(own,i.allowance),0);
  select coalesce(max(used),0) into used_n from billing_usage
    where owner_id=own and period=date_trunc('month',now())::date and key=i.allowance;
  if prem then
    -- The plan states the bucket in credits; usage is kept in micro-credits.
    lim_micro:=lim*1000000;
    incl:=not exempt and lim_micro>0 and lim_micro-used_n>=hold;
    if lim_micro>0 then
      prem_state:=jsonb_build_object('limit_micro',lim_micro,'used_micro',used_n,
        'remaining_micro',greatest(lim_micro-used_n,0),'covers',incl,
        'hold_micro',hold,'ceiling_micro',ceil_micro);
    end if;
  else
    incl:=not exempt and i.allowance is not null and used_n<lim;
  end if;
  return jsonb_build_object('payer_id',own,'model',p_model,'max_in',p_max_in,'max_out',p_max_out,
    'exempt',exempt,'included',incl,
    -- An uncovered premium call is an ordinary credit call to every reader.
    'allowance',case when prem and not incl then null else i.allowance end,
    'used',case when not prem then used_n when incl then floor(used_n/1000000.0)::bigint else 0 end,
    'limit',case when not prem then lim when incl then lim else 0 end,
    'premium',prem_state,
    'max_micro',case when exempt or incl then 0 else hold end,'metered_max_micro',mx,
    'hold_micro',hold,'ceiling_micro',case when exempt or incl then 0 else ceil_micro end,
    'overdraft_limit_micro',_wallet_llm_overdraft_limit(),
    'available_micro',greatest(_wallet_available(own),0),'rate_card_version',v,
    'rate_card_status',card.status,'price_snapshot',i.meta||jsonb_build_object('credits_per_usd',card.credits_per_usd,'supply_markup',card.supply_markup),
    'shortfall_micro',case when exempt or incl then 0
       else greatest(hold-_wallet_available(own),0) end,'needs_approval',not exempt and not incl);
end $$;

create or replace function wallet_reserve_llm(p_owner uuid,p_actor uuid,p_project uuid,p_model text,
  p_max_in int,p_max_out int,p_idempotency_key text,p_request_hash text,p_approved_micro bigint default null)
returns jsonb language plpgsql security definer set search_path=public as $$
declare q jsonb; r credit_reservations; ident text; own uuid; rid uuid; funding text; cid uuid;
begin
  own:=_wallet_llm_scope(p_actor,p_project);
  if p_owner is distinct from own then raise exception 'llm_payer_mismatch' using errcode='42501'; end if;
  if p_idempotency_key is null or length(p_idempotency_key)<1 or length(p_idempotency_key)>200
     or p_request_hash is null or p_request_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'llm_request_identity_required' using errcode='22023';
  end if;
  if p_approved_micro is not null and p_approved_micro<0 then
    raise exception 'invalid_llm_approval' using errcode='22023'; end if;
  ident:=encode(sha256(convert_to(jsonb_build_object('v',1,'actor',p_actor,'project',p_project,'model',p_model,
    'max_in',p_max_in,'max_out',p_max_out,'request_hash',p_request_hash,'approved_micro',p_approved_micro)::text,'UTF8')),'hex');
  perform _wallet_account(own);
  select * into r from credit_reservations where owner_id=own and idempotency_key=p_idempotency_key;
  if found then
    if r.kind<>'llm' or r.meta->>'request_identity' is distinct from ident then
      raise exception 'idempotency_conflict' using errcode='22023'; end if;
    return r.quote||jsonb_build_object('reservation_id',r.id,'replayed',true,'status',r.status);
  end if;
  q:=wallet_quote_llm(p_actor,p_project,p_model,p_max_in,p_max_out);
  if (q->>'needs_approval')::boolean then
    if q->>'rate_card_status'<>'active' then raise exception 'pricing_not_active' using errcode='P0001'; end if;
    if p_approved_micro is null or p_approved_micro<(q->>'max_micro')::bigint then
      raise exception 'llm_approval_required' using errcode='P0001'; end if;
  end if;
  insert into credit_reservations(owner_id,actor_id,project_id,kind,approved_micro,idempotency_key,rate_card_version,
    expires_at,quote,meta) values(own,p_actor,p_project,'llm',p_approved_micro,p_idempotency_key,q->>'rate_card_version',
    now()+interval '1 hour',q,jsonb_build_object('model',p_model,'request_identity',ident,'request_hash',p_request_hash,
      'max_in',p_max_in,'max_out',p_max_out,'execution_state','reserved','exempt',(q->>'exempt')::boolean)) returning id into rid;
  funding:=case when (q->>'included')::boolean then 'included' else 'credits' end;
  if funding='included' then
    -- chat_premium is metered: the call's hold is taken from the bucket now.
    -- Every other allowance counts calls.
    insert into billing_usage(owner_id,period,key,used) values(own,date_trunc('month',now())::date,q->>'allowance',
      case when q->>'allowance'='chat_premium' then (q->>'hold_micro')::bigint else 1 end)
    on conflict(owner_id,period,key) do update set used=billing_usage.used+excluded.used;
  elsif (q->>'max_micro')::bigint>0 then
    perform _wallet_check_budgets(own,p_project,null,(q->>'max_micro')::bigint);
    perform _wallet_hold(rid,(q->>'max_micro')::bigint);
    update credit_reservations set pending_micro=(q->>'max_micro')::bigint where id=rid;
  end if;
  insert into credit_charges(owner_id,actor_id,project_id,reservation_id,kind,model,operation,item_key,
    price_micro,funding,allowance,rate_card_version,provenance)
  values(own,p_actor,p_project,rid,'chat',p_model,'reasoning','chat',(q->>'max_micro')::bigint,funding,
    case when funding='included' then q->>'allowance' end,q->>'rate_card_version','bounded token hold') returning id into cid;
  return q||jsonb_build_object('reservation_id',rid,'charge_id',cid,'replayed',false);
end $$;

-- A released charge returns what it took. For chat_premium that is the hold
-- the reservation took from the bucket, not one call.
create or replace function _wallet_release_charge(p_charge uuid, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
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
    update billing_usage set used = greatest(0, used - case when c.allowance = 'chat_premium'
        then coalesce((select (r.quote->>'hold_micro')::bigint from credit_reservations r
                        where r.id = c.reservation_id), 0)
        else 1 end)
     where owner_id = c.owner_id and key = c.allowance
       and period = date_trunc('month', c.created_at)::date;
  end if;
  update credit_charges set status = 'released', reason = coalesce(p_reason, reason) where id = c.id;
end $$;

create or replace function wallet_settle_llm(p_reservation uuid,p_tokens_in int,p_tokens_out int,
  p_cached_in int default 0,p_cache_write int default 0,p_cost_usd numeric default null) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r credit_reservations; c credit_charges; actual bigint; billed bigint; u jsonb; price jsonb; supplier numeric;
        free boolean; cap bigint; held0 bigint; from_hold bigint; extra bigint; topup bigint := 0; owe bigint := 0;
        debt bigint; bucket bigint := 0;
begin
  if p_tokens_in is null or p_tokens_out is null or p_cached_in is null or p_cache_write is null
     or least(p_tokens_in,p_tokens_out,p_cached_in,p_cache_write)<0
     or p_cached_in::bigint+p_cache_write>p_tokens_in or p_cost_usd<0
     or p_cost_usd::text in ('NaN','Infinity','-Infinity') then
    raise exception 'invalid_llm_usage' using errcode='22023'; end if;
  u:=jsonb_build_object('input',p_tokens_in,'output',p_tokens_out,'cached',p_cached_in,'write',p_cache_write,'supplier_usd',p_cost_usd);
  select * into r from credit_reservations where id=p_reservation;
  if not found or r.kind<>'llm' then raise exception 'llm_receipt_not_found' using errcode='P0002'; end if;
  perform _wallet_account(r.owner_id);
  select * into r from credit_reservations where id=p_reservation for update;
  if r.meta ? 'usage' then
    if r.meta->'usage' is distinct from u then raise exception 'llm_settlement_conflict' using errcode='22023'; end if;
    return jsonb_build_object('reservation_id',r.id,'settled_micro',r.settled_micro,'already',r.status);
  end if;
  if r.status<>'held' then raise exception 'llm_receipt_closed' using errcode='P0001'; end if;
  -- A reservation freezes its prices, even if the draft card is edited or
  -- expires while a provider call is in flight.
  price:=r.quote->'price_snapshot';
  supplier:=case when p_cost_usd is not null then p_cost_usd else
    ((p_tokens_in-p_cached_in-p_cache_write)*_num(price->>'in')+p_cached_in*coalesce(_num(price->>'cache_read'),_num(price->>'in'))
      +p_cache_write*coalesce(_num(price->>'cache_write'),_num(price->>'in'))+p_tokens_out*_num(price->>'out'))/1000000.0 end;
  actual:=ceil(supplier*_num(price->>'credits_per_usd')*_num(price->>'supply_markup')*1000000)::bigint;
  if actual is null then raise exception 'unpriced_llm_usage' using errcode='P0001'; end if;
  select * into c from credit_charges where reservation_id=r.id for update;
  free:=c.funding='included' or coalesce((r.meta->>'exempt')::boolean,false);
  held0:=r.held_micro;
  if free then
    billed:=0; from_hold:=0;
    if c.funding='included' and c.allowance='chat_premium' then
      -- The bucket pays actual usage, never more than the call's ceiling. The
      -- reservation took the hold; the difference is returned or taken.
      bucket:=least(actual,coalesce((r.quote->'premium'->>'ceiling_micro')::bigint,(r.quote->>'hold_micro')::bigint));
      update billing_usage set used=greatest(0,used+bucket-(r.quote->>'hold_micro')::bigint)
       where owner_id=r.owner_id and key='chat_premium' and period=date_trunc('month',c.created_at)::date;
    end if;
  else
    -- Never above the quoted ceiling, and never above what was approved. A
    -- reservation quoted before the ceiling existed, or approved for its hold
    -- alone, settles as it always did: at most the hold.
    cap:=greatest(held0,least(coalesce((r.quote->>'ceiling_micro')::bigint,held0),coalesce(r.approved_micro,held0)));
    from_hold:=least(actual,held0);
    extra:=least(actual,cap)-from_hold;
    if extra>0 then
      -- 1. Credits the account still has free.
      topup:=least(extra,greatest(_wallet_available(r.owner_id),0));
      if topup>0 then perform _wallet_hold(r.id,topup); end if;
      -- 2. An overdraft: no more than this call collected, and no more than
      --    the account may owe in total.
      select debt_micro into debt from billing_accounts where owner_id=r.owner_id;
      owe:=greatest(least(extra-topup,from_hold+topup,_wallet_llm_overdraft_limit()-coalesce(debt,0)),0);
    end if;
    billed:=from_hold+topup+owe;
  end if;
  update credit_reservations set meta=meta||jsonb_build_object('usage',u,'actual_micro',actual,
    'overrun_micro',case when free then 0 else greatest(actual-held0,0) end,
    'topup_micro',topup,'overdraft_micro',owe,'allowance_micro',bucket,
    'unapproved_overrun_micro',case when free then 0 else greatest(actual-billed,0) end,
    'token_bound_exceeded',p_tokens_in>(r.meta->>'max_in')::int or p_tokens_out>(r.meta->>'max_out')::int),
    pending_micro=0,expires_at=now() where id=r.id;
  update credit_charges set price_micro=billed,units=p_tokens_in::bigint+p_tokens_out,unit='tokens',
    provenance=case when p_cost_usd is null then 'measured tokens; supplier price estimate' else 'supplier cost reported' end where id=c.id;
  -- Supplier expense is recorded even for included/admin calls, independently
  -- of the customer wallet. The reservation UUID makes settlement replay safe.
  insert into cost_ledger(id,owner_id,actor_id,project_id,category,provider,amount_usd,quantity,unit,note,estimate)
  values(r.id,r.owner_id,r.actor_id,r.project_id,'llm','atlas',round(supplier,6),p_tokens_in::bigint+p_tokens_out,'tokens',
    jsonb_build_object('model',r.meta->>'model','usage',u,'rate_card_version',r.rate_card_version,
      'reservation_id',r.id,'customer_micro',billed)::text,p_cost_usd is null)
  on conflict(id) do nothing;
  -- Included calls keep their allowance; exempt calls settle a zero-money receipt.
  if c.funding='included' then perform _wallet_settle_charge(c.id);
  else
    if from_hold+topup>0 then
      perform _wallet_consume(r.id,from_hold+topup);
      update credit_reservations set settled_micro=settled_micro+from_hold+topup where id=r.id;
      insert into credit_ledger(owner_id,actor_id,project_id,entry,delta_reserved_micro,amount_micro,reservation_id,charge_id,note)
      values(r.owner_id,r.actor_id,r.project_id,'settle',-(from_hold+topup),from_hold+topup,r.id,c.id,r.meta->>'model');
    end if;
    if owe>0 then
      update billing_accounts set debt_micro=debt_micro+owe where owner_id=r.owner_id;
      insert into credit_ledger(owner_id,actor_id,project_id,entry,delta_available_micro,amount_micro,reservation_id,charge_id,note)
      values(r.owner_id,r.actor_id,r.project_id,'debt',-owe,owe,r.id,c.id,
        'a chat call cost more than it reserved; owed from the next credits');
    end if;
    update credit_charges set status='settled',settled_micro=billed,settled_at=now() where id=c.id;
  end if;
  perform _wallet_try_close(r.id);
  return jsonb_build_object('reservation_id',r.id,'settled_micro',billed,'released_micro',greatest(held0-from_hold,0),
    'actual_micro',actual,'overdraft_micro',owe,'topup_micro',topup,'allowance_micro',bucket,
    'unapproved_overrun_micro',case when free then 0 else greatest(actual-billed,0) end);
end $$;

-- The summary reports the bucket in CREDITS (two decimals), with its unit, and
-- only for a plan that has one.
create or replace function wallet_summary(p_project uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_owner uuid := v_uid;
  a billing_accounts;
  v_ver text := rate_card_version();
  v_allow jsonb := '{}'::jsonb;
  k text;
  v_share project_shares;
  v_pb jsonb;
  v_prem int;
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
  v_prem := _allowance_limit(v_owner, 'chat_premium');
  if v_prem > 0 then
    v_allow := v_allow || jsonb_build_object('chat_premium', jsonb_build_object(
      'limit', v_prem, 'unit', 'credits',
      'used', round(coalesce((select used from billing_usage where owner_id = v_owner
                 and key = 'chat_premium' and period = date_trunc('month', now())::date), 0) / 1000000.0, 2)));
  end if;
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
