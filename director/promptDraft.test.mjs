import {test} from 'node:test';
import assert from 'node:assert/strict';
import {promptDraftIssues,finishPromptDraft} from './promptDraft.js';
const mini={family:'seedance-2',maxSeconds:15};
const source='Write a video prompt and a duration note.';
const valid='Shot 1: A courier splashes into the alley and says {Not this way.}\nDuration note: 15 seconds.';
test('ordinary conversation and structured planning never trigger a rewrite',()=>{
 assert.deepEqual(promptDraftIssues('word '.repeat(500),'Explain budgets.',mini),[]);
 assert.deepEqual(promptDraftIssues('word '.repeat(500)+'\nDuration note: 15 seconds.','Explain budgets.',mini),[]);
});
test('omitting a requested duration note cannot bypass draft checks',()=>{
 assert.ok(promptDraftIssues('Shot 1: A courier enters.',source,mini).length);
});
test('the editorial target does not override an explicit user word count',()=>{
 assert.deepEqual(promptDraftIssues('word '.repeat(300)+'\nDuration note: 15 seconds.',source+' Use 300 words.',mini),[]);
});
test('writing budgets are per pass; two valid prompts are not one oversized pass',()=>{
 const pass='word '.repeat(150);
 assert.deepEqual(promptDraftIssues(`Prompt 1\n${pass}\nPrompt 2\n${pass}\nDuration note: two 15-second passes.`,source,mini),[]);
 assert.match(promptDraftIssues('word '.repeat(205)+'\nDuration note: 15 seconds.',source,mini)[0],/205 words/);
});
test('one correction is checked again and a second miss refuses without another call',async()=>{
 const text='word '.repeat(205)+'\nDuration note: 15 seconds.';
 let calls=0; const ask=async()=>{calls++;return valid};
 assert.equal(await finishPromptDraft({text,source,vm:mini},ask),valid);assert.equal(calls,1);
 calls=0;await assert.rejects(finishPromptDraft({text,source,vm:mini},async()=>{calls++;return text}),/still failed/);assert.equal(calls,1);
 calls=0;assert.equal(await finishPromptDraft({text:valid,source,vm:mini},ask),valid);assert.equal(calls,0);
});
test('lost quote/approval or provider failure is propagated; no unapproved repair result',async()=>{
 await assert.rejects(finishPromptDraft({text:'word '.repeat(205)+'\nDuration note: 15 seconds.',source,vm:mini},async()=>{throw Error('approval denied')}),/approval denied/);
});
test('continuous-shot instructions must be inside the prompt, not its duration note',()=>{
 const vm={family:'gemini-omni'};const src='Write a video prompt. Use a single continuous shot.';
 assert.ok(promptDraftIssues('The courier walks.\nDuration note: single continuous shot. No scene cuts.',src,vm).length);
 assert.deepEqual(promptDraftIssues('Single continuous shot. No scene cuts. The courier walks.\nDuration note: 10 seconds.',src,vm),[]);
});
test('Wan shot intervals enforce guide recommendations, distinct from endpoint duration limits',()=>{
 assert.ok(promptDraftIssues('Shot 1 [00:00-00:06]: Walk.\nDuration note: 6 seconds.',source,{family:'wan3'}).length);
 assert.deepEqual(promptDraftIssues('Shot 1 (0-5s): Walk. hard cut. Shot 2 (5-10s): Stop.\nDuration note: 10 seconds.',source,{family:'wan3'}),[]);
});
test('H3 native fields, speaker/dialogue tags and requested audio survive checking',()=>{
 const vm={family:'minimax-h3'};const src='Write a video prompt with the courier saying “Not this way.”';
 const native='integrated_multimodal_description: [Shot 1] Courier (S1) says <d>[English] Not this way.</d>\noverall_soundscape: Splashes.\nnon_diegetic_music: N/A\nDuration note: 12 seconds.';
 assert.deepEqual(promptDraftIssues(native,src,vm),[]);
 assert.ok(promptDraftIssues('The courier talks.\nDuration note: 12 seconds.',src,vm).length);
 assert.ok(promptDraftIssues(native.replace('N/A','Orchestra'),src,vm).length);
});
test('unsupported quality claims cannot be invented by a prompt rewrite',()=>{
 assert.ok(promptDraftIssues(valid.replace('A courier','4K 24fps. A courier'),source,mini).length);
});
test('rewrites preserve requested dialogue once and cannot drop existing reference tags',async()=>{
 const src='Write a video prompt with the courier saying “Not this way.”';
 assert.ok(promptDraftIssues('Shot 1: The courier is silent.\nDuration note: 15 seconds.',src,mini).length);
 assert.ok(promptDraftIssues(valid.replace('{Not this way.}','{Not this way.} Audio: Not this way.'),src,mini).length);
 assert.ok(promptDraftIssues(valid.replace('{Not this way.}','{Not this way.} Audio: "Not this way"'),src,mini).length);
 await assert.rejects(finishPromptDraft({text:'@Image1 '+'word '.repeat(205)+'\nDuration note: 15 seconds.',source,vm:mini},async()=>valid),/lost a reference tag/);
});
test('markdown around H3 envelope labels is ignored during validation',()=>{
 const native='**integrated_multimodal_description:** [Shot 1] Courier (S1) says <d>[English] Not this way.</d>\n**overall_soundscape:** Splashes.\n**non_diegetic_music:** N/A\n**Duration note:** 12 seconds.';
 assert.deepEqual(promptDraftIssues(native,'Write a video prompt with the courier saying “Not this way.”',{family:'minimax-h3'}),[]);
});

// ---- shared golden cases: the queued (pod) twin answers the same ----------
import { readFileSync } from 'node:fs';
import { guideFor } from './prompt_guides.js';
const golden = JSON.parse(readFileSync(new URL('./promptDraft.cases.json', import.meta.url), 'utf8'));
for (const c of golden.cases) {
  test(`golden prompt draft: ${c.name}`, () => {
    assert.deepEqual(promptDraftIssues(c.text, c.source, c.vm), c.issues);
    const g = guideFor({ family: c.vm.family, kind: 'video', model: c.vm.id });
    assert.deepEqual({ family: c.vm.family, exact: g.exact, words: g.words }, c.contract,
      'the contract a queued turn carries is what guideFor says');
  });
}
