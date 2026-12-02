-- Fish Audio Drama 3 clones (2026-11-22). Zero-shot like Breeze: the sample
-- and its transcript ARE the voice, so a `drama` row stores no reference_id.
-- worker/voice_clone.py speaks it; the constraint has to allow the value or
-- the Create button is a PostgREST 400 (the 20260902120000 lesson).
alter table voice_clones drop constraint if exists voice_clones_provider_check;
alter table voice_clones add constraint voice_clones_provider_check
  check (provider in ('fish', 'fish-local', 'elevenlabs', 'breeze', 'drama'));
