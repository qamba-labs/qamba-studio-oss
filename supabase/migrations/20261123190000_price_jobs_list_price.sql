-- price_jobs: what a click would cost, for the label on the button.
--
-- `quote_jobs` is a dry run of the real enqueue, so it cannot answer in two
-- cases a button still has to: a studio (wallet-exempt) account, whose jobs
-- are marked 'studio' and carry no price at all, and a member while nothing
-- serves the lane (admission raises `studio_capacity_offline`). This function
-- only PRICES: it calls price_job per row and works out how the payer's trial,
-- plan allowances and credits would cover the rows, in order. It writes
-- nothing, holds nothing and admits nothing; the click still goes through the
-- quote and the approval, which are the binding figures.
create or replace function price_jobs(p_project uuid, p_jobs jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_uid    uuid := auth.uid();
  v_owner  uuid;
  v_exempt boolean;
  v_free   boolean;
  v_acct   billing_accounts;
  v_period date := date_trunc('month', now())::date;
  v_item   jsonb;
  v_q      jsonb;
  v_c      numeric;
  v_list   numeric := 0;   -- list price of every row, credits
  v_cred   numeric := 0;   -- the part the payer's credits would cover
  v_fan    numeric := 0;   -- held for work the rows queue on their own
  v_trial  int := 0;
  v_incl   int := 0;
  v_timg   int := 0;
  v_tblk   int := 0;
  v_taken  jsonb := '{}'::jsonb;   -- allowance key -> uses counted in this call
  v_refus  jsonb := '[]'::jsonb;
  v_allow  text;
  v_used   int;
begin
  if v_uid is null then
    raise exception 'not signed in' using errcode = '28000';
  end if;
  if jsonb_typeof(p_jobs) <> 'array' or jsonb_array_length(p_jobs) > 500 then
    raise exception 'p_jobs must be an array of at most 500 jobs' using errcode = '22023';
  end if;
  select owner_id into v_owner from projects where id = p_project;
  if v_owner is null or (v_owner <> v_uid and not _wallet_admin(v_uid) and not exists (
       select 1 from project_shares where project_id = p_project and user_id = v_uid)) then
    raise exception 'project not found' using errcode = 'P0002';
  end if;
  v_exempt := _wallet_admin(v_owner) or _wallet_admin(v_uid);
  v_free := not v_exempt and _wallet_plan(v_owner) = 'free';
  if v_free then
    select * into v_acct from billing_accounts where owner_id = v_owner;
    v_timg := coalesce(v_acct.trial_images, 0);
    v_tblk := coalesce(v_acct.trial_blocks, 0);
  end if;

  for v_item in select * from jsonb_array_elements(p_jobs) loop
    -- A studio account is priced as a customer would be, with no owner: the
    -- figure is the list price, and nothing about the account restricts it.
    v_q := price_job(v_item || jsonb_build_object('project_id', p_project),
                     case when v_exempt then null else v_owner end);
    if v_q ? 'refusal' then
      v_refus := v_refus || jsonb_build_object('kind', v_q->>'kind',
        'refusal', v_q->>'refusal', 'note', v_q->>'note');
      continue;
    end if;
    v_c := coalesce((v_q->>'price_micro')::numeric, 0) / 1e6;
    v_list := v_list + v_c;
    v_fan := v_fan + coalesce((v_q->>'fanout_micro')::numeric, 0) / 1e6;
    if v_exempt then continue; end if;

    -- the same order the charge uses: plan allowance, then trial, then credits
    v_allow := v_q->>'allowance';
    if v_allow is not null then
      select coalesce(max(used), 0) into v_used from billing_usage
       where owner_id = v_owner and period = v_period and key = v_allow;
      if v_used + coalesce((v_taken->>v_allow)::int, 0) < _allowance_limit(v_owner, v_allow) then
        v_taken := jsonb_set(v_taken, array[v_allow],
                             to_jsonb(coalesce((v_taken->>v_allow)::int, 0) + 1));
        v_incl := v_incl + 1;
        continue;
      elsif v_c = 0 then
        v_refus := v_refus || jsonb_build_object('kind', v_q->>'kind',
          'refusal', v_allow || '_allowance_exhausted');
        continue;
      end if;
    end if;
    if v_free and v_q->>'trial_unit' = 'images' and v_timg > 0 then
      v_timg := v_timg - 1; v_trial := v_trial + 1; continue;
    elsif v_free and v_q->>'trial_unit' = 'blocks' and v_tblk > 0 then
      v_tblk := v_tblk - 1; v_trial := v_trial + 1; continue;
    end if;
    v_cred := v_cred + v_c;
  end loop;

  return jsonb_build_object(
    'exempt', v_exempt,
    'list_credits', v_list, 'credits', v_cred, 'fanout_credits', v_fan,
    'trial_jobs', v_trial, 'included_jobs', v_incl, 'refusals', v_refus,
    'rate_card_version', rate_card_version());
end $$;

revoke all on function price_jobs(uuid, jsonb) from public, anon;
grant execute on function price_jobs(uuid, jsonb) to authenticated, service_role;
