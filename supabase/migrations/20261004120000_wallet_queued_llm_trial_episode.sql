-- COSTU-20/28/31/34/58. Applied wallet files remain immutable; this file replaces
-- three functions with their applied text plus the asserted edits below, and
-- adds two. Generated from 20260929100000_studio_cloud_wallet.sql (whose
-- bodies hash-matched live on 2026-10-04) — see docs/costu/
-- studio-cloud-release-readiness.md for the rollout and rollback.
--
--   price_job          queued llm_task -> allowance-only 'chat.queued' (never
--                      free); unknown tasks refused; a tier-1 / auto_launch
--                      plan refused for paid payers (storyboard first); a
--                      hosted request longer than the model's single pass is
--                      refused (duration_over_max) instead of quoted clamped.
--   jobs_wallet_gate   allowance-only work goes through _wallet_charge.
--   _wallet_charge     an exhausted allowance-only item is refused; trial
--                      rerolls only for a regeneration of an existing image.
--   new: _wallet_trial_regenerates (internal), wallet_episode_summary (RPC).

-- Does this image job regenerate an image the payer already has? Only two
-- things count, both checked against rows rather than taken from the client:
-- an EDIT whose source is one of the payer's own live images, and a job aimed
-- at a slot that already holds an image (a redraw or an alternate of a panel,
-- a beat or scene still, a bible sheet role, a block sheet). A bare claim in
-- the payload is not evidence and is not read.
create or replace function _wallet_trial_regenerates(p_payload jsonb, p_owner uuid, p_project uuid)
returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  t     jsonb := case when jsonb_typeof(p_payload->'target') = 'object' then p_payload->'target' end;
  v_src uuid;
  v_id  uuid;
begin
  if p_payload->>'mode' = 'edit' then
    v_src := _uuid_or_null(coalesce(
      case when jsonb_typeof(p_payload->'ref_asset_ids') = 'array' then p_payload->'ref_asset_ids'->>0 end,
      p_payload->>'source_asset_id'));
    if v_src is not null and exists (select 1 from assets a where a.id = v_src and a.kind = 'image'
                                       and a.owner_id = p_owner and a.deleted_at is null) then
      return true;
    end if;
  end if;
  if t is null then return false; end if;
  v_id := _uuid_or_null(t->>'beat_id');
  if v_id is not null then
    return exists (select 1 from beats b where b.id = v_id and b.owner_id = p_owner
                     and (p_project is null or b.project_id = p_project)
                     and nullif(b.meta->>(case when coalesce(t->>'as', '') in ('panel', 'panel_alt')
                                               then 'panel_asset_id' else 'still_asset_id' end), '') is not null);
  end if;
  v_id := _uuid_or_null(t->>'scene_id');
  if v_id is not null then
    return exists (select 1 from scenes s where s.id = v_id and s.owner_id = p_owner
                     and s.still_asset_id is not null);
  end if;
  v_id := _uuid_or_null(t->>'bible_entry_id');
  if v_id is not null then
    return exists (select 1 from bible_assets ba where ba.entry_id = v_id and ba.owner_id = p_owner
                     and ba.slot < 90 and (nullif(t->>'role', '') is null or ba.role = t->>'role'));
  end if;
  v_id := _uuid_or_null(t->>'block_id');
  if v_id is not null then
    return exists (select 1 from generation_blocks g where g.id = v_id and g.owner_id = p_owner
                     and nullif(g.params->>'sheet_asset_id', '') is not null);
  end if;
  return false;
end $$;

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
      -- A QUEUED Director/LLM call (COSTU-28/58). On the studio's lanes it runs
      -- on the pod's own model or the payer's own shared key — never on a
      -- studio provider key (worker/byok.py) — and no customer price is
      -- published for it. So it rides the plan's standard-chat allowance and
      -- is REFUSED once that is spent; it never runs free and unmetered.
      -- Per-token hosted chat is the cloud-llm path.
      if coalesce(v_p->>'task', '') not in ('chat','enhance_prompt','revise_block','extract_lore',
          'lore_update','vlm_query','flf_prompt','redraw_panels') then
        return jsonb_build_object('kind', v_kind, 'refusal', 'unknown_task',
          'note', format('%s is not a known LLM task', coalesce(nullif(v_p->>'task', ''), '(none)')),
          'rate_card_version', v_ver);
      end if;
      return jsonb_build_object('kind', v_kind, 'op', 'reasoning',
        'model', coalesce(v_model, 'ollama-local'), 'item_key', 'chat.queued', 'units', 1,
        'unit', 'call', 'unit_credits', 0, 'mult', 1, 'credits', 0, 'price_micro', 0,
        'fanout_micro', 0, 'allowance', 'chat_standard', 'provenance', 'plan allowance',
        'note', 'a queued Director call uses one of the plan''s standard chat calls',
        'rate_card_version', v_ver);
    end if;
    -- A paid plan never approves its own episode render (COSTU-31): the
    -- storyboard is approved first and the episode is quoted on its own.
    -- Studio accounts never reach this function from the gate.
    if _jtrue(v_p->'auto_launch') or coalesce(_num(v_p->>'tier'), 2) = 1 then
      return jsonb_build_object('kind', v_kind, 'refusal', 'approve_storyboard_first',
        'note', 'plan the storyboard and review it; the episode render is quoted separately',
        'rate_card_version', v_ver);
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
      -- An over-long request is REFUSED, not clamped (COSTU-20): the clamp
      -- quoted the model's maximum for a length the user asked for and the
      -- provider adapter then refuses. Split or re-plan, then re-quote.
      if v_cat.max_seconds is not null and v_ms > v_cat.max_seconds * 1000 then
        return jsonb_build_object('kind', v_kind, 'model', v_model, 'refusal', 'duration_over_max',
          'note', format('%s renders at most %s s in one pass; split or re-plan before quoting',
                         v_model, v_cat.max_seconds),
          'max_ms', v_cat.max_seconds * 1000, 'rate_card_version', v_ver);
      end if;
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
    elsif v_price = 0 then
      -- An allowance-only item has no price to fall back on: refuse it rather
      -- than let it run free once the plan's allowance is spent.
      if p_dry then
        p_new.payload := jsonb_set(p_new.payload, '{billing}', jsonb_build_object(
          'mode', 'refused', 'refusal', v_allow || '_allowance_exhausted', 'price', p_price));
        return p_new;
      end if;
      raise exception '%', v_allow || '_allowance_exhausted' using errcode = 'P0001',
        hint = format('this plan''s %s allowance is used up for the month', replace(v_allow, '_', ' '));
    end if;
  end if;

  -- 2. the one-time trial (free plan only; claimed on first use)
  if v_mode is null and v_trial is not null and _wallet_plan(p_payer) = 'free' then
    if v_acct.trial_claimed_at is null then
      perform _wallet_claim_trial(p_payer);
      select * into v_acct from billing_accounts where owner_id = p_payer for update;
    end if;
    -- Rerolls only REGENERATE an image that already exists — an edit of it, or
    -- a new take for a slot it already fills — and are spent first there. A
    -- new image only ever draws on the image allowance (COSTU-34).
    if v_trial = 'images' and v_acct.trial_rerolls > 0
       and _wallet_trial_regenerates(p_new.payload, p_payer, p_new.project_id) then
      update billing_accounts set trial_rerolls = trial_rerolls - 1 where owner_id = p_payer;
      v_mode := 'trial'; v_tunit := 'rerolls';
    elsif v_trial = 'images' and v_acct.trial_images > 0 then
      update billing_accounts set trial_images = trial_images - 1 where owner_id = p_payer;
      v_mode := 'trial'; v_tunit := 'images';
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

  -- Allowance-only work (COSTU-28/58): a queued Director call moves no money
  -- but spends one unit of the plan's allowance, or is refused when none is
  -- left. It must not take the free path below, which would run it unmetered.
  if v_price->>'op' <> 'free' and v_price->>'allowance' is not null
     and coalesce((v_price->>'price_micro')::bigint, 0) = 0
     and coalesce((v_price->>'fanout_micro')::bigint, 0) = 0 then
    -- The same scope the cloud-llm path enforces: a collaborator spends the
    -- owner's allowance only as an editor the owner has let spend.
    if v_role = 'authenticated' and v_uid is distinct from new.owner_id and not exists (
         select 1 from project_shares s where s.project_id = new.project_id and s.user_id = v_uid
            and s.role = 'editor' and coalesce(s.can_spend, false)) then
      raise exception 'spend_not_allowed' using errcode = '42501',
        hint = 'the project owner has not allowed you to spend their plan''s allowances';
    end if;
    return _wallet_charge(new, v_price, new.owner_id, v_actor, coalesce(v_enq, v_hint),
                          case when v_enq is not null then 'rpc' else 'service' end, v_dry);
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

-- One episode's money, for the budget panel (COSTU-31). Read-only. The
-- budget figure is the one `_wallet_check_budgets` enforces — held minus
-- released over the episode's reservations — so the panel and the refusal
-- can never disagree. Spent is settled customer credits; reserved is what is
-- held and not yet settled (charges in flight plus unallocated headroom, e.g.
-- an approved episode launch whose blocks are not queued yet). The remaining
-- estimate prices the newest storyboard's blocks that have no take and are
-- not in flight, at today's card, through the same price_job a quote uses.
create or replace function wallet_episode_summary(p_episode uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_uid     uuid := auth.uid();
  v_proj    uuid;
  v_owner   uuid;
  v_share   project_shares;
  v_stages  jsonb := jsonb_build_object(
    'storyboard', jsonb_build_object('spent_credits', 0, 'reserved_credits', 0, 'covered_jobs', 0, 'released_jobs', 0),
    'video',      jsonb_build_object('spent_credits', 0, 'reserved_credits', 0, 'covered_jobs', 0, 'released_jobs', 0),
    'finishing',  jsonb_build_object('spent_credits', 0, 'reserved_credits', 0, 'covered_jobs', 0, 'released_jobs', 0));
  v_spent   bigint := 0;
  v_pending bigint := 0;
  v_head    bigint := 0;
  v_used    bigint := 0;
  v_lim     bigint;
  v_plim    bigint;
  v_pused   bigint := 0;
  v_sb      uuid;
  v_est     bigint := 0;
  v_left    int := 0;
  v_unpriced int := 0;
  v_ver     text := rate_card_version();
  r         record;
  q         jsonb;
begin
  if v_uid is null then raise exception 'not signed in' using errcode = '42501'; end if;
  select project_id into v_proj from episodes where id = p_episode;
  if v_proj is null then raise exception 'episode not found' using errcode = 'P0002'; end if;
  select owner_id into v_owner from projects where id = v_proj;
  if v_owner is distinct from v_uid and not _wallet_admin(v_uid) then
    select * into v_share from project_shares where project_id = v_proj and user_id = v_uid;
    if not found then raise exception 'you cannot see this episode' using errcode = '42501'; end if;
  end if;

  for r in
    select case when c.operation = 'video' then 'video'
                when c.operation = 'finishing'
                  or (c.operation = 'audio' and coalesce(c.kind, '') not in ('tts', 'voice_clone')) then 'finishing'
                else 'storyboard' end as stage,
           coalesce(sum(case when c.status = 'settled' and c.funding = 'credits' then c.settled_micro end), 0) as spent,
           coalesce(sum(case when c.status = 'pending' and c.funding = 'credits' then c.price_micro end), 0) as pending,
           count(*) filter (where c.funding in ('included', 'trial') and c.status <> 'released') as covered,
           count(*) filter (where c.status = 'released') as released
      from credit_charges c where c.episode_id = p_episode group by 1
  loop
    v_stages := jsonb_set(v_stages, array[r.stage], jsonb_build_object(
      'spent_credits', r.spent / 1000000.0, 'reserved_credits', r.pending / 1000000.0,
      'covered_jobs', r.covered, 'released_jobs', r.released));
    v_spent := v_spent + r.spent; v_pending := v_pending + r.pending;
  end loop;

  select coalesce(sum(held_micro - released_micro), 0) into v_used
    from credit_reservations where episode_id = p_episode;
  select coalesce(sum(greatest(held_micro - settled_micro - released_micro - pending_micro, 0)), 0) into v_head
    from credit_reservations where episode_id = p_episode and status = 'held';
  select limit_micro into v_lim from credit_budgets where episode_id = p_episode;
  select limit_micro into v_plim from credit_budgets where project_id = v_proj and episode_id is null;
  if v_plim is not null then
    select coalesce(sum(held_micro - released_micro), 0) into v_pused
      from credit_reservations where project_id = v_proj;
  end if;

  select id into v_sb from storyboards where episode_id = p_episode
   order by version desc nulls last, created_at desc limit 1;
  if v_sb is not null then
    for r in select g.id from generation_blocks g
              where g.storyboard_id = v_sb and g.active_take_id is null
                and g.status not in ('queued', 'generating')
    loop
      v_left := v_left + 1;
      q := price_job(jsonb_build_object('kind', 'master_pass', 'lane', 'gpu',
                       'payload', jsonb_build_object('block_id', r.id)), v_owner);
      if q ? 'refusal' then v_unpriced := v_unpriced + 1;
      else v_est := v_est + coalesce((q->>'price_micro')::bigint, 0);
      end if;
    end loop;
  end if;

  return jsonb_build_object(
    'episode_id', p_episode, 'project_id', v_proj,
    'payer_is_you', v_owner = v_uid,
    'exempt', _wallet_admin(v_owner) or _wallet_admin(v_uid),
    'can_spend', v_owner = v_uid or _wallet_admin(v_uid) or coalesce(v_share.can_spend, false),
    'spent_credits', v_spent / 1000000.0,
    'reserved_credits', (v_pending + v_head) / 1000000.0,
    'unallocated_reserved_credits', v_head / 1000000.0,
    'remaining_estimate_credits', case when v_sb is null then null else v_est / 1000000.0 end,
    'remaining_blocks', v_left, 'unpriced_blocks', v_unpriced,
    'budget', jsonb_build_object(
      'limit_credits', v_lim / 1000000.0,
      'used_credits', v_used / 1000000.0,
      'left_credits', case when v_lim is null then null else greatest(v_lim - v_used, 0) / 1000000.0 end,
      'project_limit_credits', v_plim / 1000000.0,
      'project_used_credits', case when v_plim is null then null else v_pused / 1000000.0 end),
    'stages', v_stages,
    'rate_card', jsonb_build_object('version', v_ver,
                   'status', (select status from rate_cards where version = v_ver)));
end $$;

revoke execute on function _wallet_trial_regenerates(jsonb, uuid, uuid) from public, anon, authenticated;
revoke execute on function wallet_episode_summary(uuid) from public, anon;
grant execute on function wallet_episode_summary(uuid) to authenticated, service_role;
