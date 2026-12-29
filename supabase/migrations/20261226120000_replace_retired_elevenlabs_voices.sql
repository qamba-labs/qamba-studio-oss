-- ElevenLabs deletes its old default voices on 2026-12-31. Every character cast
-- on one moves to the replacement ElevenLabs names for it
-- (elevenlabs.io/docs/help-center/product/voice-customization/my-voices/
-- what-are-default-voices, read 2026-12-26).
--
-- `el_voice_was` keeps the old id: recordings are filed under the voice that
-- made them, and the worker reuses those for lines whose words did not change
-- (`dialogue_synth.former_voice`). Nothing recorded is touched, and neither is
-- the reference clip pinned to a character.
--
-- APPLY AFTER the worker deploy that reads `el_voice_was`. An older worker
-- would speak the new voice but not find the old recordings. The new worker
-- already speaks the replacement for a row that still has the old id, so this
-- makes the rows say what is spoken; it is not what makes them speak.
--
-- Safe to run twice. Rollback: scripts/wallet_testbed/rollback_20261226120000.sql
with replaced(old_id, new_id) as (values
  ('EXAVITQu4vr4xnSDxMaL', 'OZ0L6eISlOejga3XjDFt'),         -- Sarah -> Talia
  ('pFZP5JQG7iQjIQuC4Bku', '22N9cF8z0o7y23njdyaY'),         -- Lily -> Florence
  ('Xb7hH8MSUJpSbSDYk0k2', 'BFd5oBc2DDna33pSi4Gf'),         -- Alice -> Alicia
  ('FGY2WhTYpPnrIDTdsKH5', 'WQP7cQUF5aAS6Axh5yaa'),         -- Laura -> Elara
  ('cgSgspJ2msm6clMCkdW9', 'g7LVvkPWALzPxOQbF6OE'),         -- Jessica -> Jade
  ('bIHbv24MWmeRgasZH58o', '7QN34D2r3hCNwbOYIeK0'),         -- Will -> Warren
  ('IKne3meq5aSn9XLyUdCD', 'jSuBIjxMKhqIfb0wCK1F'),         -- Charlie -> Baxter
  ('TX3LPaxmHKxFdv7VOQHJ', 'ktkP7Nsj67dw2zcplQYt'),         -- Liam -> Lawrence
  ('nPczCjzI2devNBz1zQrb', '8dEUmyPMdDdK91vboYih'),         -- Brian -> Sawyer
  ('onwK4e9ZLuTAKqWW03F9', 'fnYMz3F5gMEDGMWcH1ex'),         -- Daniel -> Finley
  ('JBFqnCBsd6RMkjVDRZzb', '6WwXjDDEMyNmFG95zycZ')          -- George -> Eldrin
)
update bible_entries e
   set doc = e.doc || jsonb_build_object('el_voice_id', r.new_id, 'el_voice_was', r.old_id)
  from replaced r
 where e.doc->>'el_voice_id' = r.old_id;
