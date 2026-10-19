-- TWO SMALL CLIP FLAGS FOR THE EDITOR.
--
-- `disabled`: a clip that stays on the cut and does not play. The preview
-- skips it and the render treats its slot as a gap — black and silent on V1,
-- nothing on an audio lane — so a take can be tried without it and brought
-- back without re-cutting. `false` for every existing clip is today's cut.
--
-- `link_group_id`: clips sharing one select as one, so a title, a music cue
-- and the picture they belong to move, nudge, copy and delete together. It
-- sits BESIDE `linked_clip_id` (the A/V pair, which mirrors geometry) rather
-- than replacing it: a group is a selection convenience, a pair is one edit.
-- Null — no group — for every existing clip.
--
-- The browser writes either column only on rows that already carry it, so a
-- frontend that ships before this migration keeps working without them.
-- Unqualified, like every column in this directory: the local plane's schema
-- is generated from bare table names.
alter table clips add column if not exists disabled boolean not null default false;
alter table clips add column if not exists link_group_id uuid;
create index if not exists clips_link_group_idx on clips (link_group_id)
  where link_group_id is not null;
