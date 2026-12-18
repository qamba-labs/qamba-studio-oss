-- A Studio Cloud chat call reserves an ESTIMATE, not the worst case, and may
-- cost more than it reserved within a limit the customer approved.
--
-- WHY. The hold was sized from the request's BYTE count (an upper bound on
-- tokens) at the dearest rate a supplier could ever charge. Measured on the 51
-- finished calls before this change, the hold averaged 6.6x the charge on
-- Claude Opus (82 credits held, 12.5 charged) and 55x on Gemini Flash, and a
-- customer holding 132 credits was refused a call that would have cost about
-- 35. Real requests measured 0.17-0.25 tokens per byte (p95 0.52).
--
-- THE ESTIMATE is half the byte bound, priced at the dearest rate settlement
-- can bill (ordinary input or a 5-minute cache write), plus the whole output
-- limit. THE CEILING is the whole byte bound at that same rate. Because both
-- use one rate and one output limit, ceiling < 2 x estimate, always.
--
-- WHAT A CALL MAY COST. Settlement bills actual usage, capped at
--   least(ceiling, the amount the customer approved).
-- A client that approved only the estimate (every build before this one) is
-- therefore billed exactly as before: never above the hold. A client that
-- showed the ceiling and approved it may be billed above the hold:
--   1. from the credits the account still has free, then
--   2. as an overdraft (billing_accounts.debt_micro), at most the amount this
--      call already collected and at most _wallet_llm_overdraft_limit() owed
--      per account. Debt is repaid first from the next credits (wallet_grant)
--      and blocks new paid work meanwhile (_wallet_available subtracts it).
-- Anything beyond that is the studio's cost, recorded on the reservation.
--
-- MARGIN. A call collects at least its hold, and its price is under twice its
-- hold, so over half its price is collected even when an overdraft is never
-- repaid. That stays above supplier cost at the card's markup.
--
-- Rollback: scripts/wallet_testbed/rollback_20261212213614.sql.

create or replace function _wallet_llm_overdraft_limit() returns bigint
language sql immutable as $$ select 50000000::bigint $$;  -- 50 credits owed per account
revoke all on function _wallet_llm_overdraft_limit() from public, anon, authenticated;

create or replace function wallet_quote_llm(p_actor uuid,p_project uuid,p_model text,p_max_in int,p_max_out int)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare own uuid; v text; i rate_card_items; card rate_cards; used_n int; lim int; mx bigint;
        hold bigint; ceil_micro bigint; rate_in numeric; per_usd numeric;
        exempt boolean; incl boolean;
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
  lim:=coalesce(_allowance_limit(own,i.allowance),0);
  select coalesce(max(used),0) into used_n from billing_usage
    where owner_id=own and period=date_trunc('month',now())::date and key=i.allowance;
  incl:=not exempt and i.allowance is not null and used_n<lim;
  return jsonb_build_object('payer_id',own,'model',p_model,'max_in',p_max_in,'max_out',p_max_out,
    'exempt',exempt,'included',incl,'allowance',i.allowance,'used',used_n,'limit',lim,
    'max_micro',case when exempt or incl then 0 else hold end,'metered_max_micro',mx,
    'hold_micro',hold,'ceiling_micro',case when exempt or incl then 0 else ceil_micro end,
    'overdraft_limit_micro',_wallet_llm_overdraft_limit(),
    'available_micro',greatest(_wallet_available(own),0),'rate_card_version',v,
    'rate_card_status',card.status,'price_snapshot',i.meta||jsonb_build_object('credits_per_usd',card.credits_per_usd,'supply_markup',card.supply_markup),
    'shortfall_micro',case when exempt or incl then 0
       else greatest(hold-_wallet_available(own),0) end,'needs_approval',not exempt and not incl);
end $$;

create or replace function wallet_settle_llm(p_reservation uuid,p_tokens_in int,p_tokens_out int,
  p_cached_in int default 0,p_cache_write int default 0,p_cost_usd numeric default null) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r credit_reservations; c credit_charges; actual bigint; billed bigint; u jsonb; price jsonb; supplier numeric;
        free boolean; cap bigint; held0 bigint; from_hold bigint; extra bigint; topup bigint := 0; owe bigint := 0;
        debt bigint;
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
    'topup_micro',topup,'overdraft_micro',owe,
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
    'actual_micro',actual,'overdraft_micro',owe,'topup_micro',topup,
    'unapproved_overrun_micro',case when free then 0 else greatest(actual-billed,0) end);
end $$;
