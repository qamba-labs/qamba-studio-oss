import {test} from 'node:test';
import assert from 'node:assert/strict';
import {atlasBody,atlasCost} from './atlasVideo.ts';
import {atlasVideo} from './byokAdapters.ts';

test('Atlas chain preserves first and last frames and explicit minimum duration',()=>{
  const b=atlasBody('bytedance/seedance-2.0-mini',{start:'first',end:'last'},{prompt:'move',mode:'flf',seconds:2});
  assert.equal(b.image,'first');assert.equal(b.last_image,'last');assert.equal(b.duration,4);
  assert.equal(atlasCost(b),0.044);
});
test('Atlas rejects discarded references, unsupported audio and oversized requests',()=>{
  assert.throws(()=>atlasBody('alibaba/wan-3.0',{images:['img']},{prompt:'x',mode:'t2v'}));
  assert.throws(()=>atlasBody('google/gemini-omni-1.1-flash',{audio:['audio']},{prompt:'x',mode:'r2v'}));
  assert.throws(()=>atlasBody('bytedance/seedance-2.0-mini',{}, {prompt:'x',seconds:31}));
});
test('Atlas polls a single submission and preserves the completed receipt',async()=>{
  const calls:unknown[]=[];
  const answers=[{data:{id:'task'}},{data:{status:'processing'}},{data:{status:'completed',outputs:['https://example.test/result.mp4']}}];
  const out=await atlasVideo({row:{} as never,spec:{adapter:'atlas-video',model:'alibaba/wan-3.0'},prompt:'test',seconds:2,sleep:async()=>{}},async(...args)=>{calls.push(args);return answers.shift() as never;});
  assert.equal(out.meta.task_id,'task');assert.equal(out.costUsd,0.08);assert.equal(calls.length,3);
});

import cases from '../../director/atlas_body_cases.json' with {type:'json'};
for(const c of cases) test('Atlas Python/browser parity '+c.model+' '+c.req.mode,()=>{
  assert.deepEqual(atlasBody(c.model,c.shot,c.req),c.body);
});

// ---- COSTU-20: documented media limits refuse before the paid submit -------
import { atlasMediaCheck } from './atlasVideo.ts';

test('media over a documented limit is refused, naming each problem', () => {
  assert.throws(() => atlasMediaCheck('bytedance/seedance-2.0-mini/reference-to-video',
    { audio: ['a'], audioMs: [4000] }, 'r2v'), /needs at least one reference image or video/);
  assert.throws(() => atlasMediaCheck('google/gemini-omni-1.1-flash/reference-to-video',
    { images: ['i'], videos: ['v'], videoMs: [4000] }, 'r2v'), /at most 3s/);
  assert.throws(() => atlasMediaCheck('bytedance/seedance-2.5/reference-to-video',
    { videos: ['a', 'b'], videoMs: [20000, 15000] }, 'r2v'), /total at most 30s/);
  assert.throws(() => atlasMediaCheck('google/gemini-omni-1.1-flash/video-edit',
    { videos: ['src'], videoMs: [11000] }, 'edit'), /source video must be at most 10s/);
});

test('an unmeasured clip is named, not guessed, and a valid request passes', () => {
  assert.deepEqual(atlasMediaCheck('bytedance/seedance-2.5/reference-to-video',
    { videos: ['a'], videoMs: [null] }, 'r2v'), ['reference videos durations']);
  assert.deepEqual(atlasMediaCheck('bytedance/seedance-2.5/image-to-video',
    { start: 's', end: 'e' }, 'flf'), []);
});

test('the adapter refuses before ANY request when the media breaks a limit', async () => {
  const calls: unknown[] = [];
  await assert.rejects(atlasVideo({ row: {} as never, spec: { adapter: 'atlas-video', model: 'bytedance/seedance-2.0-mini' },
    prompt: 'test', seconds: 4, mode: 'r2v', shot: { audio: ['a'], audioMs: [4000] }, sleep: async () => {} } as never,
    async (...args) => { calls.push(args); return {} as never; }), /reference audio needs/);
  assert.equal(calls.length, 0, 'nothing reached Atlas');
});
