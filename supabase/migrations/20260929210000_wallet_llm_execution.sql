-- COSTU-28/35/36. One receipt for every LLM call, including included/exempt.
-- Applied wallet files remain immutable. Provider credentials stay at the edge.
create or replace function _wallet_llm_scope(p_actor uuid,p_project uuid) returns uuid
language plpgsql stable security definer set search_path=public as $$
declare own uuid; s project_shares;
begin
  if p_actor is null or p_project is null or not exists(select 1 from profiles where id=p_actor) then
    raise exception 'llm_actor_and_project_required' using errcode='42501';
  end if;
  select owner_id into own from projects where id=p_project;
  if own is null then raise exception 'project_not_found' using errcode='P0002'; end if;
  if own<>p_actor then
    select * into s from project_shares where project_id=p_project and user_id=p_actor;
    if not found or s.role<>'editor' or not coalesce(s.can_spend,false) then
      raise exception 'spend_not_allowed' using errcode='42501';
    end if;
  end if;
  return own;
end $$;

create or replace function _wallet_llm_rate(p_version text,p_model text) returns rate_card_items
language plpgsql stable security definer set search_path=public as $$
declare i rate_card_items;
begin
  if p_model is null or length(p_model)>160 then raise exception 'llm_model_required' using errcode='22023'; end if;
  select * into i from _rate_item(p_version,'reasoning','chat',p_model);
  if i.item_key is null or i.item_key='chat.unknown' or i.formula<>'tokens'
     or _num(i.meta->>'in') is null or _num(i.meta->>'out') is null
     or _num(i.meta->>'in')<0 or _num(i.meta->>'out')<0
     or coalesce(_num(i.meta->>'cache_read'),0)<0 or coalesce(_num(i.meta->>'cache_write'),0)<0 then
    raise exception 'unpriced_llm_model' using errcode='P0001';
  end if;
  if i.meta ? 'valid_until' and (i.meta->>'valid_until')::timestamptz<=now() then
    raise exception 'llm_rate_stale' using errcode='P0001';
  end if;
  return i;
end $$;

create or replace function wallet_quote_llm(p_actor uuid,p_project uuid,p_model text,p_max_in int,p_max_out int)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare own uuid; v text; i rate_card_items; card rate_cards; used_n int; lim int; mx bigint;
        exempt boolean; incl boolean;
begin
  own:=_wallet_llm_scope(p_actor,p_project);
  if p_max_in is null or p_max_out is null or p_max_in<1 or p_max_in>65536 or p_max_out<1 or p_max_out>8192 then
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

-- No callers should retain the old ambiguous seven-argument reserve contract.
drop function if exists wallet_reserve_llm(uuid,uuid,uuid,text,int,int,text);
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
    insert into billing_usage(owner_id,period,key,used) values(own,date_trunc('month',now())::date,q->>'allowance',1)
    on conflict(owner_id,period,key) do update set used=billing_usage.used+1;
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

create or replace function wallet_begin_llm(p_reservation uuid,p_actor uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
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
  -- Serialize acceptance provider work across actors: concurrent fresh balance
  -- checks must not each spend the same last part of the owner's $5 budget.
  perform pg_advisory_xact_lock(hashtextextended('studio-atlas-cloud-budget',0));
  if exists(select 1 from credit_reservations where kind='llm' and id<>r.id and status='held'
    and meta->>'execution_state'='running' and expires_at>now()) then
    return jsonb_build_object('authorized',false,'state','provider_busy'); end if;
  update credit_charges set execution_started_at=now() where id=c.id;
  update credit_reservations set meta=meta||jsonb_build_object('execution_state','running'),
    expires_at=now()+interval '3 minutes' where id=r.id;
  return jsonb_build_object('authorized',true);
end $$;

create or replace function wallet_llm_status(p_actor uuid,p_project uuid,p_key text) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare own uuid; r credit_reservations; c credit_charges;
begin
  own:=_wallet_llm_scope(p_actor,p_project);
  select * into r from credit_reservations where owner_id=own and idempotency_key=p_key;
  if not found then return jsonb_build_object('found',false); end if;
  if r.kind<>'llm' or r.actor_id is distinct from p_actor or r.project_id is distinct from p_project then
    raise exception 'llm_receipt_not_found' using errcode='42501'; end if;
  select * into c from credit_charges where reservation_id=r.id;
  return jsonb_build_object('found',true,'state',r.meta->>'execution_state','status',r.status,'result',c.execution_result,
    'request_hash',r.meta->>'request_hash','approved_micro',r.approved_micro,'quote',r.quote,'reservation_id',r.id);
end $$;

create or replace function wallet_settle_llm(p_reservation uuid,p_tokens_in int,p_tokens_out int,
  p_cached_in int default 0,p_cache_write int default 0,p_cost_usd numeric default null) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r credit_reservations; c credit_charges; actual bigint; billed bigint; u jsonb; price jsonb; supplier numeric;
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
  billed:=case when c.funding='included' or (r.meta->>'exempt')::boolean then 0 else least(actual,r.held_micro) end;
  update credit_reservations set meta=meta||jsonb_build_object('usage',u,'actual_micro',actual,
    'unapproved_overrun_micro',case when c.funding='included' or (r.meta->>'exempt')::boolean then 0
      else greatest(actual-r.held_micro,0) end,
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
    if billed>0 then
      perform _wallet_consume(r.id,billed);
      update credit_reservations set settled_micro=settled_micro+billed where id=r.id;
      insert into credit_ledger(owner_id,actor_id,project_id,entry,delta_reserved_micro,amount_micro,reservation_id,charge_id,note)
      values(r.owner_id,r.actor_id,r.project_id,'settle',-billed,billed,r.id,c.id,r.meta->>'model');
    end if;
    update credit_charges set status='settled',settled_micro=billed,settled_at=now() where id=c.id;
  end if;
  perform _wallet_try_close(r.id);
  return jsonb_build_object('reservation_id',r.id,'settled_micro',billed,'released_micro',r.held_micro-billed,
    'actual_micro',actual,'unapproved_overrun_micro',case when billed>0 then greatest(actual-billed,0) else 0 end);
end $$;

create or replace function wallet_finish_llm(p_reservation uuid,p_actor uuid,p_result jsonb,
  p_usage jsonb default null,p_error text default null) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r credit_reservations; c credit_charges; result jsonb;
begin
  select * into r from credit_reservations where id=p_reservation;
  if not found or r.kind<>'llm' or p_actor is null or r.actor_id is distinct from p_actor then
    raise exception 'llm_receipt_not_found' using errcode='42501'; end if;
  perform _wallet_account(r.owner_id);
  select * into r from credit_reservations where id=p_reservation for update;
  select * into c from credit_charges where reservation_id=r.id for update;
  if c.execution_started_at is null then raise exception 'llm_execution_not_started' using errcode='P0001'; end if;
  if c.status<>'pending' then return jsonb_build_object('already',c.status,'result',c.execution_result); end if;
  if p_error is null then
    if p_result is null or octet_length(p_result::text)>1048576 or p_usage is null then
      raise exception 'llm_result_and_usage_required' using errcode='22023'; end if;
    result:=wallet_settle_llm(r.id,(p_usage->>'input')::int,(p_usage->>'output')::int,
      coalesce((p_usage->>'cached')::int,0),coalesce((p_usage->>'write')::int,0),null);
    update credit_charges set execution_result=p_result where id=c.id;
    update cost_ledger set note=(note::jsonb||jsonb_build_object('balance_before',p_result->'balance_before',
      'balance_after',p_result->'balance_after','measured_debit_usd',p_result->'measured_debit_usd'))::text where id=r.id;
    update credit_reservations set meta=meta||jsonb_build_object('execution_state','done') where id=r.id;
  else
    perform _wallet_release_charge(c.id,left(p_error,120));
    update credit_charges set execution_result=jsonb_build_object('error',left(p_error,120)) where id=c.id;
    update credit_reservations set expires_at=now(),meta=meta||jsonb_build_object('execution_state','failed') where id=r.id;
    perform _wallet_try_close(r.id);
    result:=jsonb_build_object('released',true);
  end if;
  return result;
end $$;

-- A timeout after the paid POST is not evidence that the provider did nothing.
-- Release the customer's hold/allowance but retain a one-shot unknown receipt;
-- neither reconnect nor expiry may authorize resubmitting that request.
create or replace function wallet_mark_llm_unknown(p_reservation uuid,p_actor uuid,p_reason text,
 p_supplier_usd numeric default null) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r credit_reservations; c credit_charges;
begin
  select * into r from credit_reservations where id=p_reservation;
  if not found or r.kind<>'llm' or p_actor is null or r.actor_id is distinct from p_actor then
    raise exception 'llm_receipt_not_found' using errcode='42501'; end if;
  if p_supplier_usd<0 or p_supplier_usd::text in ('NaN','Infinity','-Infinity') then
    raise exception 'invalid_llm_usage' using errcode='22023'; end if;
  perform _wallet_account(r.owner_id);
  select * into r from credit_reservations where id=p_reservation for update;
  select * into c from credit_charges where reservation_id=r.id for update;
  if c.execution_started_at is null then raise exception 'llm_execution_not_started' using errcode='P0001'; end if;
  if c.status<>'pending' then return jsonb_build_object('already',c.status,'state',r.meta->>'execution_state'); end if;
  perform _wallet_release_charge(c.id,'provider outcome unverified');
  update credit_charges set execution_result=jsonb_build_object('error','cloud_outcome_unverified') where id=c.id;
  update credit_reservations set expires_at=now(),meta=meta||jsonb_build_object('execution_state','unknown',
    'provider_error',left(p_reason,120),'supplier_loss_state',case when p_supplier_usd is null then 'unverified' else 'balance_debit_measured' end)
    where id=r.id;
  perform _wallet_try_close(r.id);
  if p_supplier_usd is not null then
    insert into cost_ledger(id,owner_id,actor_id,project_id,category,provider,amount_usd,unit,note,estimate)
    values(r.id,r.owner_id,r.actor_id,r.project_id,'llm','atlas',round(p_supplier_usd,6),'balance debit',
      jsonb_build_object('model',r.meta->>'model','reservation_id',r.id,'outcome','unknown','customer_micro',0)::text,true)
    on conflict(id) do nothing;
  end if;
  return jsonb_build_object('released',true,'state','unknown');
end $$;

-- The open build carries no rate-card rows: the studio's supplier prices
-- stay in the closed repository (STU-491 decision 2, STU-533).

revoke all on function _wallet_llm_scope(uuid,uuid),_wallet_llm_rate(text,text),wallet_quote_llm(uuid,uuid,text,int,int),
 wallet_reserve_llm(uuid,uuid,uuid,text,int,int,text,text,bigint),wallet_begin_llm(uuid,uuid),
 wallet_settle_llm(uuid,int,int,int,int,numeric),wallet_finish_llm(uuid,uuid,jsonb,jsonb,text),wallet_llm_status(uuid,uuid,text),
 wallet_mark_llm_unknown(uuid,uuid,text,numeric) from public,anon,authenticated;
grant execute on function wallet_quote_llm(uuid,uuid,text,int,int),wallet_reserve_llm(uuid,uuid,uuid,text,int,int,text,text,bigint),
 wallet_begin_llm(uuid,uuid),wallet_settle_llm(uuid,int,int,int,int,numeric),wallet_finish_llm(uuid,uuid,jsonb,jsonb,text),wallet_llm_status(uuid,uuid,text),
 wallet_mark_llm_unknown(uuid,uuid,text,numeric) to service_role;
