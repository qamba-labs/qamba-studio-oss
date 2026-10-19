-- What a render WAS, on every job_timings row, for the ETA (PERF-1).
--
-- job_timings existed to answer "how long will this take" and could not: no
-- master_pass row ever carried a width, a frame count or a step count (0 of
-- 1,057 on 2026-09-25), because the worker read them off the payload and a
-- master pass's payload names a block rather than a size. Every estimate in the
-- app therefore fell back to a constant. worker/timing_facts.py now reads the
-- facts off the graph ComfyUI was handed, and these columns hold them.
--
-- Additive and nullable. Until this is applied the worker records the legacy
-- columns only (sb.record_timing retries without these on a refusal), which it
-- now fills for the first time too, so nothing breaks in either order.
--
-- PRIVACY: this table is readable by every signed-in account (shared ETA
-- telemetry), so it holds COUNTS — how many adapters, pictures, sound files —
-- and never which. A hash of a set drawn from a dozen catalogue keys is
-- enumerable, so it would not be a substitute.

alter table job_timings add column if not exists mode text;
-- Sum of (megapixels x frames) over every graph the job submitted: the work
-- unit the estimator divides by. A job may submit several (a post chain window
-- by window), so the legacy width/height/frames hold only the largest.
alter table job_timings add column if not exists mp_frames numeric;
-- Seconds inside sampler phases; load_seconds is claim to first sampler tick.
alter table job_timings add column if not exists active_seconds numeric;
alter table job_timings add column if not exists passes int;
alter table job_timings add column if not exists submits int;
alter table job_timings add column if not exists images_in int;
alter table job_timings add column if not exists videos_in int;
alter table job_timings add column if not exists audio_in int;
alter table job_timings add column if not exists loras int;
alter table job_timings add column if not exists refine boolean;
alter table job_timings add column if not exists split_pass boolean;
-- 'graph' = measured live off the submitted graph; 'backfill' = derived after
-- the fact from the take's asset (scripts/backfill_job_timing_facts.sql), whose
-- frame count is the DELIVERED one with the warmup added back approximately.
alter table job_timings add column if not exists facts_source text;

-- The estimator reads recent sized rows per kind.
create index if not exists job_timings_kind_idx on job_timings (kind, created_at desc);
