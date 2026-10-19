-- COSTU-22: a review whose checks did not all run is INCOMPLETE — never a pass.
--
-- Until now the only verdicts were keep/patch/retake/flag, so a take the
-- visual judge never examined was stored as `keep` (overall capped at 0.85)
-- and counted as a pass everywhere: the storyboard chip, the sequence roll-up
-- and `_activate_if_better`. worker/reviewer/qa_state.py writes `incomplete`
-- and degrades to `flag` + an `incomplete:` auto_action marker while this
-- constraint still refuses it, so the migration can land before or after the
-- worker without breaking either.
alter table take_reviews drop constraint if exists take_reviews_verdict_check;
alter table take_reviews add constraint take_reviews_verdict_check
  check (verdict in ('keep', 'patch', 'retake', 'flag', 'incomplete'));
