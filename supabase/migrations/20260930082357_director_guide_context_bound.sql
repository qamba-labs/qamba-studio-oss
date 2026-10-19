-- COSTU-20/28: accommodate complete public guides and all Director tools.
-- Gemini only; scope, approval, rate freshness and premium bounds are unchanged.
create or replace function wallet_quote_llm(p_actor uuid,p_project uuid,p_model text,p_max_in int,p_max_out int)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare own uuid; v text; i rate_card_items; card rate_cards; used_n int; lim int; mx bigint;
        exempt boolean; incl boolean;
begin
  own:=_wallet_llm_scope(p_actor,p_project);
  if p_max_in is null or p_max_out is null or p_max_in<1 or p_max_in>(case when p_model='atlas/google/gemini-3.8-flash' then 131072 else 65536 end) or p_max_out<1 or p_max_out>8192 then
    raise exception 'invalid_llm_token_bounds' using errcode='22023';
  end if;
  v:=rate_card_version(); i:=_wallet_llm_rate(v,p_model);
  select * into card from rate_cards where version=v;
  -- Cache-write pricing may exceed ordinary input; the entire input could be
  -- written at the more expensive 1h rate. Thinking shares the output ceiling.
  mx:=ceil((p_max_in*greatest(_num(i.meta->>'in'),coalesce(_num(i.meta->>'cache_write'),0),
       coalesce(_num(i.meta->>'cache_write_1h'),0))+p_max_out*_num(i.meta->>'out'))
       /1000000.0*card.credits_per_usd*card.supply_markup*1000000)::bigint;
  exempt:=_wallet_admin(own) or _wallet_admin(p_actor);
  lim:=coalesce(_allowance_limit(own,i.allowance),0);
  select coalesce(max(used),0) into used_n from billing_usage
    where owner_id=own and period=date_trunc('month',now())::date and key=i.allowance;
  incl:=not exempt and i.allowance is not null and used_n<lim;
  return jsonb_build_object('payer_id',own,'model',p_model,'max_in',p_max_in,'max_out',p_max_out,
    'exempt',exempt,'included',incl,'allowance',i.allowance,'used',used_n,'limit',lim,
    'max_micro',case when exempt or incl then 0 else mx end,'metered_max_micro',mx,
    'available_micro',greatest(_wallet_available(own),0),'rate_card_version',v,
    'rate_card_status',card.status,'price_snapshot',i.meta||jsonb_build_object('credits_per_usd',card.credits_per_usd,'supply_markup',card.supply_markup),
    'shortfall_micro',case when exempt or incl then 0
       else greatest(mx-_wallet_available(own),0) end,'needs_approval',not exempt and not incl);
end $$;
