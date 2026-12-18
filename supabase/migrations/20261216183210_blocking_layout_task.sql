-- The 3D blocking layout task (`llm_task` / task `blocking_layout`, worker/layout3d.py).
--
-- One model call per scene that writes `scenes.meta.layout3d`; the browser renders blocking frames
-- from it (src/lib/blocking3d). Two places refuse or misroute a task they do not name:
--
--  * price_job answers `unknown_task` for any llm_task outside its list, so the job could not be
--    quoted at all. It rides the plan's standard chat allowance exactly like `redraw_panels`, which
--    it most resembles (a storyboard tool that calls a hosted model and writes rows).
--  * _executor_job_gpu would class it as GPU work and wake the 96 GB worker for a model call. It is
--    CPU work, like the other hosted-model tasks.
--
-- price_job is 27 KB; it is edited IN PLACE from its live definition (one list gains one name)
-- rather than restated, and the edit refuses to run if the list it edits is not there. A later
-- migration that restates price_job must keep 'blocking_layout' in that list.
--
-- Rollback: run the same two edits with the name removed (see the end of this file).

do $mig$
declare
  d text;
begin
  select pg_get_functiondef('public.price_job(jsonb,uuid)'::regprocedure) into d;
  if position('''redraw_panels'',''blocking_layout''' in d) = 0 then
    if position('''flf_prompt'',''redraw_panels'') then' in d) = 0 then
      raise exception 'price_job no longer carries the llm task list this migration edits';
    end if;
    d := replace(d, '''flf_prompt'',''redraw_panels'') then',
                    '''flf_prompt'',''redraw_panels'',''blocking_layout'') then');
    execute d;
  end if;
end
$mig$;

create or replace function _executor_job_gpu(p_lane text, p_model text, p_kind text, p_payload jsonb)
returns boolean language sql immutable as $$
  select not (
       (p_lane = 'cpu' and p_kind in ('asset_ingest', 'audio_slice', 'assemble_take', 'assemble_cut',
          'frame_extract', 'block_from_clip', 'clip_render', 'cue_sheet', 'speech_levels', 'patch_splice',
          'tl_render', 'take_review'))
    or (p_lane = 'api' and p_kind = 'api_generate')
    or (p_kind = 'tts' and coalesce(p_payload->>'provider', '') in ('elevenlabs', 'openai', 'fish', 'voxtral'))
    or p_kind = 'embed'
    or (p_kind = 'llm_task'
        and coalesce(p_payload->>'task', '') in ('enhance_prompt', 'revise_block', 'redraw_panels',
                                                  'lore_update', 'extract_lore', 'blocking_layout')
        and coalesce(p_model, '') not like 'ollama%'
        and coalesce(p_payload->>'backend', '') not like 'ollama%'))
$$;

-- Rollback (not run):
--   do $r$ declare d text; begin
--     select pg_get_functiondef('public.price_job(jsonb,uuid)'::regprocedure) into d;
--     execute replace(d, '''redraw_panels'',''blocking_layout'') then', '''redraw_panels'') then');
--   end $r$;
--   and restate _executor_job_gpu without 'blocking_layout'.
