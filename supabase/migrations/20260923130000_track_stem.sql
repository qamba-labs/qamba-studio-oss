-- COSTU-59: which delivery stem a lane feeds — dialogue / music / effects.
-- NULL means "infer" (worker/mix.stem_of): a video lane is the picture's own
-- sound, i.e. dialogue; an audio lane is read by its name (Music, Ambience,
-- SFX, Dialogue…); anything unrecognised is effects. The timeline render's
-- `payload.stems` writes one 48 kHz WAV per stem beside the master.
alter table tracks add column if not exists stem text
  check (stem in ('dialogue', 'music', 'effects'));
