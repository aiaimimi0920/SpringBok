import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCheckpoint } from '../src/sba/checkpoint.mjs';
import { checkpointEligible } from '../cloud/deployment-checkpoints.mjs';

const resource = {key:'target-0', versionDigest:'a'.repeat(64)};
const start = {sequence:1,id:'worker-publish',status:'started',effects:'POSSIBLE',resources:[resource]};
const end = {...start,sequence:2,status:'succeeded',effects:'COMMITTED'};
test('checkpoint effects are conservative and unknown or failed ends the sequence',()=>{
  assert.equal(checkpointEligible({schemaVersion:2,action:'deploy'}),false);
  assert.equal(checkpointEligible({schemaVersion:3,action:'verify'}),false);
  for(const row of [{...start,resources:[resource,resource]},{...start,resources:[{...resource,versionDigest:'private'}]},
    {...start,resources:[{...resource,key:'foo'}]},{...start,resources:[{...resource,url:'private'}]}])
    assert.throws(()=>validateCheckpoint(row,[]));
  for(const patch of [{id:'wrong'},{status:'started'},{status:'unknown',effects:'NONE'},{effects:'POSSIBLE'}])
    assert.throws(()=>validateCheckpoint({...end,...patch},[start]));
  assert.throws(()=>validateCheckpoint(end,[{...start,effects:'NONE'}]));
  for(const status of ['failed','unknown']){
    const terminal=validateCheckpoint({...end,status,effects:status==='unknown'?'POSSIBLE':'NONE'},[start]);
    assert.throws(()=>validateCheckpoint({...start,sequence:3,id:'new-stage'},[start,terminal]));
  }
});
test('checkpoint history cannot repeat stage identities or exceed 32 pairs',()=>{
  const prior=[];
  for(let n=0;n<32;n++)for(const row of [start,end])prior.push(validateCheckpoint({...row,id:`stage-${n}`,sequence:prior.length+1},prior));
  assert.throws(()=>validateCheckpoint({...start,sequence:65},prior));
  assert.throws(()=>validateCheckpoint({...start,sequence:3},[start,end]));
});
