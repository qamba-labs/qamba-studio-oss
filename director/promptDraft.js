// Check copyable Director drafts, never ordinary conversation or storyboard rows.
import { guideFor, requestsMusic } from './prompt_guides.js';

function draftParts(text) {
  const body = String(text).replace(/\*\*/g, '').split(/\n\s*(?:#{1,6}\s*)?(?:brief\s+)?duration\s*note\b/i)[0];
  const headings = [...body.matchAll(/(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:prompt|pass|clip)\s*\d+\b[^\n]*/gi)];
  return headings.length > 1 ? headings.map((m, i) => body.slice(m.index, headings[i + 1]?.index)) : [body];
}

export function promptDraftIssues(text, source, vm) {
  const guide = guideFor({ family: vm.family, kind: 'video', model: vm.id });
  // An explicit prompt request plus a copyable draft/duration note identifies
  // this output contract. A chat summary or structured storyboard is untouched.
  if (!guide.exact || !/\bprompt\b/i.test(source)) return [];
  if (!/duration\s*note\b/i.test(text)) {
    return /duration\s*note\b/i.test(source)
      ? ['Return the copyable prompt and the requested brief Duration note.'] : [];
  }
  const issues = [];
  const allDrafts = draftParts(text).join('\n');
  for (const match of source.matchAll(/\b(?:saying|says|say)\s*[“"]([^”"]+)[”"]/gi)) {
    // Audio prose often repeats the same spoken words without the final period.
    const line = match[1].replace(/[.!?]+$/, '');
    if (!allDrafts.includes(line)) issues.push(`Preserve the requested spoken words: ${line}`);
    else if (allDrafts.split(line).length - 1 > source.split(line).length - 1) {
      issues.push('Write each requested spoken take once; do not duplicate it in shared audio instructions.');
    }
  }
  for (const draft of draftParts(text)) {
    const count = (draft.match(/\S+/g) ?? []).length;
    // The guide's editorial target cannot override the user's explicit word count.
    if (guide.words && !/\b\d+\s*(?:[-–]\s*\d+\s*)?words?\b/i.test(source)
      && count > Math.ceil(guide.words * 1.2)) {
      issues.push(`This pass has ${count} words; trim toward ${guide.words} words (writing target, not an API limit).`);
    }
    if (!/\b(?:4k|8k|\d+\s*fps)\b/i.test(source) && /\b(?:4k|8k|\d+\s*fps)\b/i.test(draft)) {
      issues.push('Remove invented output resolution or frame-rate settings.');
    }
    if (vm.family === 'minimax-h3') {
      if (!/integrated[_ ]multimodal[_ ]description\s*:/i.test(draft)
        || !/overall[_ ]soundscape\s*:/i.test(draft) || !/non[_ ]diegetic[_ ]music\s*:/i.test(draft)
        || !/\[Shot\s+\d+\]/i.test(draft)) issues.push('Use H3’s three native fields and [Shot N] tags.');
      if (/\b(?:saying|says|dialogue)\b/i.test(source) && (!/\(S\d+\)/.test(draft)
        || !/<d>\[[^\]]+\][\s\S]*?<\/d>/.test(draft))) issues.push('Use an (S1) speaker and <d>[Language] dialogue</d> tags.');
      if (!requestsMusic(source) && !/non[_ ]diegetic[_ ]music\s*:\s*(?:N\/A|None)\b/i.test(draft)) {
        issues.push('Use non_diegetic_music: N/A; the user requested no music.');
      }
    }
    if (vm.family === 'wan3') {
      const time = s => s.includes(':') ? s.split(':').reduce((a, b) => a * 60 + Number(b), 0) : Number(s);
      for (const m of draft.matchAll(/[\[(](\d+(?::\d{2})?)s?\s*[-–]\s*(\d+(?::\d{2})?)s?[\])]/g)) {
        const seconds = time(m[2]) - time(m[1]);
        if (seconds < 2 || seconds > 5) issues.push('Use the guide-recommended 2–5 second shot segments, preserving the requested total duration.');
      }
    }
    if (vm.family === 'gemini-omni' && /(?:single|one) continuous (?:shot|take)|no (?:scene )?cuts/i.test(source)
      && (!/(?:single|one) continuous (?:shot|take)/i.test(draft) || !/no (?:scene )?cuts/i.test(draft))) {
      issues.push('Put “Single continuous shot. No scene cuts.” inside the copyable prompt.');
    }
  }
  return [...new Set(issues)];
}

export async function finishPromptDraft({ text, source, vm }, ask) {
  const issues = promptDraftIssues(text, source, vm);
  if (!issues.length) return text;
  // Exactly one new, independently approved model call; no editing/generation
  // tools. A second failure stays visible instead of certifying a bad draft.
  const revised = await ask(`Revise this video prompt draft. Follow the selected vendor guide.\n`
    + `Original request:\n${source}\nDraft:\n${text}\nCorrections:\n${issues.join('\n')}\n`
    + 'Preserve the story, spoken words and total duration. Return only the corrected prompt(s) and a brief Duration note.');
  const refs = text.match(/@(?:Image|Video|Audio)\s*\d+|\b(?:Image|Video|Audio)\s+\d+\b/g) ?? [];
  if (!/duration\s*note\b/i.test(revised) || promptDraftIssues(revised, source, vm).length) {
    throw Error('The video prompt still failed its guide checks after one rewrite. Shorten the brief and retry; this draft is not validated.');
  }
  if (refs.some(ref => !revised.includes(ref))) throw Error('The rewrite lost a reference tag. This draft is not validated; retry with the reference roles stated explicitly.');
  return revised;
}
