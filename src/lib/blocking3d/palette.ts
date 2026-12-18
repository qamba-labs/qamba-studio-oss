/**
 * The colour key: which clay colour stands for which character in a blocking render.
 *
 * A blocking frame shows mannequins, and the panel prompt has to say who each one is or the image
 * model guesses — so the colour each figure is drawn in and the sentence that names it come from ONE
 * place. Assignment is by the order the cast first appears in the layout's shots, so a re-render of the
 * same layout keeps every colour, and the first five colours are the ones measured as easy to tell
 * apart under the night lighting (blue, orange, pale blue, green, red).
 */
import type { CastMember, SceneLayout } from "./layout.ts";

export const KEY_COLORS: { name: string; hex: string }[] = [
  { name: "blue", hex: "#3c48a8" },
  { name: "orange", hex: "#b8743f" },
  { name: "pale blue", hex: "#8fc4da" },
  { name: "green", hex: "#3f8f55" },
  { name: "red", hex: "#b04040" },
  { name: "purple", hex: "#7a4fa8" },
  { name: "yellow", hex: "#c9a83a" },
  { name: "teal", hex: "#2f8f8f" },
  { name: "pink", hex: "#c06c9a" },
  { name: "white", hex: "#d8d8d2" },
];
/** Armoured henchmen and creatures share one near-black (a slate grey reads as blue under night
 *  light, next to a blue lead), so a crowd does not eat the palette. */
export const DARK = { name: "black", hex: "#1d1d20" };

/**
 * name -> colour, in order of first appearance across the shots. A CROWD (a name placed more than
 * once in one shot: troopers, guards) takes the shared near-black; everyone else gets their own
 * colour. Judged on placements rather than on costume words, because a lead in armour with a helmet
 * is still one person the frame has to tell apart from the troops behind him.
 */
export function castColors(layout: SceneLayout): Map<string, { name: string; hex: string }> {
  const out = new Map<string, { name: string; hex: string }>();
  const order: string[] = [];
  const crowd = new Set<string>();
  for (const s of layout.shots) {
    const seen = new Set<string>();
    for (const p of s.people) {
      if (seen.has(p.name)) crowd.add(p.name);
      seen.add(p.name);
      if (!order.includes(p.name)) order.push(p.name);
    }
  }
  for (const n of Object.keys(layout.cast)) if (!order.includes(n)) order.push(n);
  let i = 0;
  for (const n of order) out.set(n, crowd.has(n) ? DARK : KEY_COLORS[i++ % KEY_COLORS.length]);
  return out;
}

const BUILD_WORD: Record<string, [string, string]> = {
  woman: ["a woman", "women"], man: ["a man", "men"], girl: ["a girl", "girls"], boy: ["a boy", "boys"],
  large: ["a heavy figure", "heavy figures"], creature: ["a creature", "creatures"],
};
const OUTFIT_WORD: Record<string, string> = {
  jacket: "in a short jacket and trousers", robe: "in a long robe", coat: "in a long coat",
  armor: "in armour", dress: "in a dress", suit: "in a suit", cloak: "in a cloak", plain: "",
};
const HAIR_WORD: Record<string, string> = {
  ponytail: "with a ponytail", short: "", long: "with long hair", bald: "bald", bun: "with a bun",
  helmet: "in a round helmet with a glowing visor slit", hood: "hooded",
};

/** What one mannequin LOOKS like, in words: the shape a model can match a figure by. A colour alone
 *  is the weakest cue in the frame, and the first live run showed it leaking straight into the
 *  costume ("the blue figure is Aiko" -> Aiko drawn in blue). Pure. */
export function describeFigure(who: CastMember | undefined, plural = false): string {
  const w = who ?? {};
  const [one, many] = BUILD_WORD[w.build ?? "man"] ?? BUILD_WORD.man;
  const tall = (w.height ?? 1.75) >= 2;
  const base = plural ? `${tall ? "tall " : ""}${many}` : tall ? `a tall ${one.replace(/^an? /, "")}` : one;
  const bits = [OUTFIT_WORD[w.outfit ?? "plain"] ?? "", HAIR_WORD[w.hair ?? "short"] ?? ""].filter(Boolean);
  if (w.glow) bits.push("with a glowing chest");
  return [base + (bits.length ? ` ${bits[0]}` : ""), ...bits.slice(1)].join(", ");
}

/**
 * The sentence a panel prompt carries about one shot's blocking render: who each figure is, by its
 * colour AND its shape and what it holds, for the people the frame actually shows (`visible`, from the
 * renderer; every placed person when it is not given). Naming someone who is not in the frame invites
 * the model to add them.
 */
export function colorKeySentence(layout: SceneLayout, shot: number, visible?: string[]): string {
  const colors = castColors(layout);
  const s = layout.shots.find((x) => x.shot === shot);
  const placed = s ? s.people : [];
  let names = [...new Set(placed.map((p) => p.name))];
  if (visible) names = names.filter((n) => visible.includes(n));
  if (!names.length) return "It shows the place only; no people are in the shot.";
  const parts = names.map((n) => {
    const here = placed.filter((p) => p.name === n);
    const colour = colors.get(n)?.name ?? "grey";
    const crowd = here.length > 1;
    const held = [...new Set(here.flatMap((p) => [p.hold?.right, p.hold?.left]).filter(Boolean))];
    const holds = held.length ? `, holding ${held.map((h) => `a ${h}`).join(" and ")}` : "";
    return crowd
      ? `the ${colour} figures (${describeFigure(layout.cast[n], true)}${holds}) are each ${n}`
      : `the ${colour} figure (${describeFigure(layout.cast[n])}${holds}) is ${n}`;
  });
  return `In it the people are plain clay mannequins, told apart by colour and shape: ${parts.join("; ")}.`;
}
