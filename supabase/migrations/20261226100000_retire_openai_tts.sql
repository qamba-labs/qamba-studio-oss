-- OpenAI shuts gpt-4o-mini-tts (with tts-1 and tts-1-hd) down on 2027-01-06
-- (developers.openai.com/api/docs/deprecations, read 2026-12-26). Nothing it
-- sells replaces it for reading a line: the model it names is a Realtime one
-- whose words "may not match your text word for word". So the row is switched
-- OFF rather than moved to another model.
--
-- The row stays: finished clips and old jobs name it, and
-- `scripts/sync_model_catalog.py` carries the same values. Nothing about a
-- character changes here. Clips it recorded are files and keep playing, and
-- the worker reads the provider name `openai` as "none named"
-- (worker/handlers/tts.py), so a retried job speaks in the character's own
-- voice.
--
-- Independent of the worker and web deploys: applied first, it only takes the
-- row out of a picker. The code that stops CALLING the model is the deploy.
--
-- Rollback: scripts/wallet_testbed/rollback_20261226100000.sql (only useful
-- before the shutdown date).
do $$
declare n int;
begin
  update model_catalog
     set enabled = false,
         capabilities = coalesce(capabilities, '{}'::jsonb) || jsonb_build_object(
           'blocked', 'OpenAI shut this model down on 6 January 2027',
           'note', 'Retired. OpenAI shut its text-to-speech models down on 6 '
                   'January 2027. Clips it recorded still play; new lines use '
                   'ElevenLabs or a local voice engine.')
   where id = 'openai-tts';
  get diagnostics n = row_count;
  if n <> 1 then
    raise exception 'expected one openai-tts row, got %', n;
  end if;
end $$;
