-- MiniMax-H3-Image is admin-only until MiniMax authorises hosted use.
--
-- Its community licence (2026-11-10) §IV.1 requires "a separate, prior written
-- authorization from MiniMax" before the model is offered as a Hosted Service to
-- third parties, whatever the revenue — stricter than the H3 video licence, whose
-- authorization threshold is $20M a year. It also excludes the US, EU, UK and
-- Korea as territories. Same treatment as Qwen Image 2.1's non-commercial
-- licence (2026-09-26): the row is listed and works for admins, and members are
-- not offered it. Delete this row once MiniMax's authorization is in hand.
insert into model_visibility (model_id, model_key, visibility, note)
values ('minimax-h3-image-local', 'minimax-h3-image', 'admins',
        'MiniMax-H3-Image licence §IV.1: hosted use for third parties needs MiniMax''s written authorization (request via platform.minimax.io/console/license); admins only until granted')
on conflict (model_id) do update
   set model_key = excluded.model_key, visibility = excluded.visibility,
       note = excluded.note, updated_at = now();
