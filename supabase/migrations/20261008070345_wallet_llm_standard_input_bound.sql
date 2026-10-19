-- COSTU-28 (found by the A1 genuine-member run, 2026-10-08 05:13 UTC):
-- wallet_quote_llm allowed 131,072 input tokens for Gemini 3.8 Flash only, so
-- GPT-6 Luna — priced as a STANDARD chat model by 20261008004619 and given the
-- standard 131,072 input limit by the cloud-llm edge (billing/cloudLLM.mjs
-- cloudInputLimit) — was refused `invalid_llm_token_bounds` on every full
-- Director turn (≈79k bounded input with the tool schemas). The bound was
-- checked before the admin exemption, so it failed for everyone; the earlier
-- Luna verification was a smaller request under 65,536.
--
-- The limit now follows the price row: a model drawing the chat_standard
-- allowance gets the standard 131,072, everything else (premium) keeps 65,536.
-- One source of truth with the edge, which also keys the limit on `standard`.
-- The rate lookup moves before the bound so the row is known; an unpriced model
-- still refuses exactly as before (its own error, from _wallet_llm_rate).
--
-- APPLIED 2026-10-08 07:03:45 UTC with owner approval (the precondition held:
-- the live body's md5 was 076d8478…, the 20260930082357 body).
-- Rollback: re-apply the function body from 20260930082357_director_guide_context_bound.sql.
-- Testbed: scripts/wallet_testbed/llm_execution_behaviour.sql (Luna 131,072 accepted,
-- 131,073 refused; premium 65,537 still refused).
create or replace function wallet_quote_llm(p_actor uuid,p_project uuid,p_model text,p_max_in int,p_max_out int)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare own uuid; v text; i rate_card_items; card rate_cards; used_n int; lim int; mx bigint;
        exempt boolean; incl boolean;
begin
  own:=_wallet_llm_scope(p_actor,p_project);
  if p_max_in is null or p_max_out is null or p_max_in<1 or p_max_out<1 or p_max_out>8192 then
    raise exception 'invalid_llm_token_bounds' using errcode='22023';
  end if;
  v:=rate_card_version(); i:=_wallet_llm_rate(v,p_model);
  if p_max_in>(case when i.allowance='chat_standard' then 131072 else 65536 end) then
    raise exception 'invalid_llm_token_bounds' using errcode='22023';
  end if;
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
