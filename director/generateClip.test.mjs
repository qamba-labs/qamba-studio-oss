import test from 'node:test';
import assert from 'node:assert/strict';
import {configureTools, runTool, resetToolCaches} from './tools.js';
const row={id:'atlas-seedance2.5',provider:'atlas',kind:'video',enabled:true,modes:['t2v','i2v'],max_seconds:30,capabilities:{min_seconds:4}};
function setup(rows=[row]) {
  resetToolCaches(); const writes=[];
  configureTools({db:{get:async()=>rows,ins:async(table,body)=>{writes.push(body);return {...body,id:'job'};}},lore:{}});
  return writes;
}
const ctx={projectId:'fixture',episodeId:'episode',settings:{video_model:row.id}};
test('Director preserves selected hosted model, lane, duration and resolution',async()=>{
  const writes=setup(); await runTool('generate_clip',{prompt:'alley',duration_ms:4000,width:854,height:480},ctx);
  const j=writes[0]; assert.equal(j.kind,'api_generate'); assert.equal(j.lane,'api');
  assert.equal(j.model_id,row.id); assert.equal(j.payload.model_key,row.id);
  assert.equal(j.payload.duration_ms,4000); assert.equal(j.payload.width,854); assert.equal(j.payload.height,480);
});
test('explicit local model takes precedence and uses GPU lane',async()=>{
  const writes=setup([row,{id:'h3-local',kind:'video',provider:'local',enabled:true}]);
  await runTool('generate_clip',{prompt:'alley',model_key:'minimax-h3',duration_ms:4000},ctx);
  assert.equal(writes[0].model_id,'h3-local'); assert.equal(writes[0].kind,'clip_gen');
});
test('invalid models, durations and modes never enqueue a fallback render',async()=>{
  for(const args of [{model_key:'missing'},{duration_ms:3000},{duration_ms:31000},{mode:'r2v'},{loras:[{id:'style'}]}]) {
    const writes=setup(); const result=await runTool('generate_clip',{prompt:'alley',...args},ctx);
    assert.ok(result.error); assert.equal(writes.length,0);
  }
  const writes=setup([{...row,enabled:false}]); assert.ok((await runTool('generate_clip',{prompt:'alley'},ctx)).error);assert.equal(writes.length,0);
});
