// The ElevenLabs voices the studio casts from, for the pickers that name a cast
// voice and offer a recast. The list is `director/voices.json`, the checked
// mirror of worker/dialogue_synth.py's VOICE_TABLE, which does the casting.
import { VOICES, currentVoice } from "../../director/cast_voice.js";

export interface ElVoice {
  id: string;
  name: string;
  gender: "f" | "m";
  hint: string;
}

export const EL_VOICES: ElVoice[] = VOICES.map((v) => ({
  id: v.voice_id, name: v.name, gender: v.gender as "f" | "m",
  hint: v.reads_as.slice(0, 4).join(", ")
    + ["british", "australian"].filter((a) => v.reads_as.indexOf(a) > 3)
      .map((a) => `, ${a}`).join(""),
}));

export { currentVoice };

/** The name of the voice an id speaks in now, or null for one not listed. */
export const elVoiceName = (id?: string | null): string | null =>
  EL_VOICES.find((v) => v.id === currentVoice(id))?.name ?? null;
