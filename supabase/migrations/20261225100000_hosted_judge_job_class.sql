-- A review batch on a hosted video judge (Gemini, Qwen) is API calls and
-- ffmpeg, so it runs on the CPU worker. The batch names its judge in
-- `payload.transport` (worker/reviewer/transport.py batch_job); every other
-- batch still needs the GPU worker's own judge. The rest of the function is
-- unchanged from 20261223100000.
--
-- Rollback: scripts/wallet_testbed/rollback_20261225100000.sql.
create or replace function _executor_job_gpu(p_lane text, p_model text, p_kind text, p_payload jsonb)
returns boolean language sql immutable as $$
  select not (
       (p_lane = 'cpu' and p_kind in ('asset_ingest', 'audio_slice', 'assemble_take', 'assemble_cut',
          'frame_extract', 'block_from_clip', 'clip_render', 'cue_sheet', 'speech_levels', 'patch_splice',
          'tl_render', 'take_review'))
    or (p_lane = 'api' and p_kind = 'api_generate')
    or (p_kind = 'tts' and coalesce(p_payload->>'provider', '') in ('elevenlabs', 'openai', 'fish', 'voxtral', 'qwen-audio'))
    or p_kind = 'embed'
    or (p_kind in ('visual_review_batch', 'sequence_review')
        and coalesce(p_payload->>'transport', '') in ('hosted', 'gemini', 'qwen'))
    or (p_kind = 'llm_task'
        and coalesce(p_payload->>'task', '') in ('enhance_prompt', 'revise_block', 'redraw_panels',
                                                  'lore_update', 'extract_lore', 'blocking_layout')
        and coalesce(p_model, '') not like 'ollama%'
        and coalesce(p_payload->>'backend', '') not like 'ollama%'))
$$;
