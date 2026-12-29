// Which ElevenLabs library voice a written description gets.
//
// The casting rule, ported from `dialogue_synth.cast_voice`, over the shared
// table (`voices.json`, a mirror of its VOICE_TABLE). Gender is a HARD filter
// when the prose declares one (vocal register terms included), and within the
// surviving pool more keyword hits outrank table order. Keyword affinity alone
// once handed "warm low mezzo-soprano" to a male voice.
//
// Its own module because two places cast from a browser: the director's
// `recast_voice`, and the wizard's "record the voices" button.
import VOICE_DOC from "./voices.json" with { type: "json" };

export const VOICES = VOICE_DOC.voices;

/** The voice an id speaks in now. ElevenLabs retired its old default voices on
 *  2026-12-31; a character cast on one still carries its id, and the worker
 *  records them in the replacement (`dialogue_synth.EL_REPLACED`). */
export const currentVoice = (id) => VOICE_DOC.replaced[id] ?? id;

const FEM_RE = /\b(soprano|mezzo(?:-soprano)?|contralto|alto|woman|female|girl|feminine|she|her)\b/;
const MASC_RE = /\b(baritone|bass|tenor|man|male|boy|masculine|he|his)\b/;

export function castVoice(descriptor, taken, hint = "") {
  const d = String(descriptor || "").toLowerCase();
  const probe = `${d} ${String(hint || "").toLowerCase()}`;
  const g = FEM_RE.test(probe) ? "f" : MASC_RE.test(probe) ? "m" : null;
  const filtered = g ? VOICES.filter((v) => v.gender === g) : VOICES;
  const pool = filtered.length ? filtered : VOICES;
  const hits = (v) => v.reads_as.filter((k) => d.includes(k)).length;
  // Stable sort, so equal-scoring voices keep table order — the tie-break the
  // Python relies on.
  const ranked = pool.filter((v) => hits(v) > 0).sort((a, b) => hits(b) - hits(a))
    .map((v) => v.voice_id);
  for (const v of pool) if (!ranked.includes(v.voice_id)) ranked.push(v.voice_id);
  return ranked.find((v) => !taken.has(v)) ?? ranked[0];
}
