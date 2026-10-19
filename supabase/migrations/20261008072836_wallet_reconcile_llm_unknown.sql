-- COSTU-28 D2 + D3 (owner decision 2026-10-08): an operator path for an UNKNOWN
-- cloud Director receipt, which books what the supplier actually charged.
--
-- An unknown outcome (the provider may have run the call; the edge never saw a
-- result) releases the member's hold and allowance and keeps the request id so
-- it can never be paid twice. Until now nothing could close it: the member's
-- client blocks new Director messages for that project until the receipt reads
-- `failed`, and the ledger kept whatever the edge measured at the time — on
-- 2026-10-08 a lagging Atlas balance was filed as a measured $0 while Atlas
-- billed $0.01359825 (receipt 2930d57a, read off the Atlas console).
--
-- wallet_reconcile_llm_unknown(reservation, supplier_usd, source[, estimate]):
--   * admins only (an authenticated caller must pass is_admin(); the service
--     role and the database owner may also call it);
--   * only an `unknown` receipt, once (a repeat returns the first decision);
--   * the member side is unchanged — they were not charged and stay uncharged;
--     the receipt reads `failed`, which is what lets their client clear the
--     saved request and send again;
--   * the supplier side is booked: the ledger row for the reservation gets the
--     reconciled amount (the previous amount kept in its note), and cloud-llm's
--     spend caps count `meta.reconciled.supplier_usd` (billing/cloudLLM.mjs);
--   * an amount above the receipt's own worst case (its byte-bounded input at
--     the dearest input price plus its output ceiling) is refused: that is a
--     different call's debit.
--
-- Rollback: drop function wallet_reconcile_llm_unknown(uuid,numeric,text,boolean);
-- receipts already reconciled keep their meta and ledger amounts (data, not schema).
-- APPLIED 2026-10-08 07:28:36 UTC on the owner's instruction. Read back: anon has
-- no execute; the A1 member is refused admin_required. First use: receipt
-- 2930d57a reconciled to $0.01359825 (Atlas console 05:18 UTC), ledger 0.013598.
create or replace function wallet_reconcile_llm_unknown(p_reservation uuid, p_supplier_usd numeric,
  p_source text, p_estimate boolean default false) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r credit_reservations; scale numeric; bound numeric;
begin
  if auth.uid() is not null and not is_admin() then
    raise exception 'admin_required' using errcode='42501'; end if;
  if p_supplier_usd is null or p_supplier_usd<0 or p_supplier_usd::text in ('NaN','Infinity','-Infinity') then
    raise exception 'invalid_llm_usage' using errcode='22023'; end if;
  if coalesce(btrim(p_source),'')='' then
    raise exception 'reconcile_source_required' using errcode='22023'; end if;
  select * into r from credit_reservations where id=p_reservation for update;
  if not found or r.kind<>'llm' then raise exception 'llm_receipt_not_found' using errcode='P0002'; end if;
  if r.meta ? 'reconciled' then
    return jsonb_build_object('already',true,'reservation_id',r.id,'reconciled',r.meta->'reconciled');
  end if;
  if r.meta->>'execution_state' is distinct from 'unknown' then
    raise exception 'llm_receipt_not_unknown' using errcode='P0001'; end if;
  scale:=_num(r.quote->'price_snapshot'->>'credits_per_usd')*_num(r.quote->'price_snapshot'->>'supply_markup')*1000000;
  bound:=(r.quote->>'metered_max_micro')::numeric/nullif(scale,0);
  if bound is null or p_supplier_usd>bound then
    raise exception 'reconcile_amount_exceeds_bound' using errcode='22023'; end if;
  update credit_reservations set meta=meta||jsonb_build_object('execution_state','failed',
    'supplier_loss_state','reconciled',
    'reconciled',jsonb_build_object('at',now(),'by',auth.uid(),'supplier_usd',p_supplier_usd,
      'source',left(btrim(p_source),200),'estimate',coalesce(p_estimate,false),'previous_state','unknown'))
   where id=r.id;
  insert into cost_ledger(id,owner_id,actor_id,project_id,category,provider,amount_usd,unit,note,estimate)
  values(r.id,r.owner_id,r.actor_id,r.project_id,'llm','atlas',round(p_supplier_usd,6),'supplier debit',
    jsonb_build_object('model',r.meta->>'model','reservation_id',r.id,'outcome','unknown_reconciled',
      'customer_micro',0,'source',left(btrim(p_source),200))::text,coalesce(p_estimate,false))
  on conflict(id) do update set amount_usd=excluded.amount_usd, estimate=excluded.estimate, unit=excluded.unit,
    note=((case when cost_ledger.note ~ '^\s*\{' then cost_ledger.note::jsonb
                else jsonb_build_object('text',cost_ledger.note) end)
          ||jsonb_build_object('outcome','unknown_reconciled','previous_amount_usd',cost_ledger.amount_usd,
                               'source',left(btrim(p_source),200)))::text;
  return jsonb_build_object('reservation_id',r.id,'state','failed','supplier_usd',round(p_supplier_usd,6),
    'customer_micro',0);
end $$;
revoke all on function wallet_reconcile_llm_unknown(uuid,numeric,text,boolean) from public, anon;
grant execute on function wallet_reconcile_llm_unknown(uuid,numeric,text,boolean) to authenticated, service_role;
