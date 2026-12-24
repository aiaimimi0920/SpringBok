import test from 'node:test';
import assert from 'node:assert/strict';
import { writerAdapter } from '../sdk/r2-writer.mjs';
import { businessCall, transferWriter } from '../cloud/engine-adapter.mjs';
import { sbaDigest } from '../cloud/sba-control.mjs';

test('dedicated R2 writer: re-observe, preserve data, conditional CAS, no re-entry after conflict',async()=>{
  const instanceId='dc-'+'1'.repeat(32), taskId='dc-'+'2'.repeat(32), repository='example/service';
  const parent={instanceId,parentTaskId:instanceId,parentRunId:73,requestDigest:'a',resultDigest:'b',journalDigest:'c',inventoryDigest:'d'};
  let state={instanceId,writer:instanceId,generation:4,retained:true}, race=false, version='v1', old='one', calls=0;
  const bucket={get:async()=>({size:42,version,etag:old,json:async()=>structuredClone(state)}),put:async(key,text,options)=>{
    calls++;assert.equal(key,'control');assert.deepEqual(options,{onlyIf:{etagMatches:'one'}});
    if(race)return null;
    state=JSON.parse(text);old='two';version='v2';return {etag:old,version};
  }};
  let quiescent=true;
  const observe=async()=>({quiescent,disposition:'partial',rollbackSha:null,versions:[{key:'target-0',versionDigest:'f'.repeat(64)}]});
  const handler=writerAdapter({bucket,key:'control',instanceId,repository,observe});
  const env={SBA_ENGINE:{fetch:(url,init)=>handler(new Request(url,init))}};
  const observation=await businessCall(env,'inspect',{parent,repository});
  const context={...parent,lockDigest:observation.lockDigest,versions:observation.versions,evidenceDigest:await sbaDigest({parent,observation})};
  const run=()=>transferWriter(env,{context,taskId,repository,sourceSha:'c'.repeat(40)},74);
  quiescent=false;await assert.rejects(run);assert.equal(calls,0);
  quiescent=true;race=true;await assert.rejects(run);assert.equal(state.writer,instanceId);
  race=false;assert.equal((await run()).writer,taskId);assert.deepEqual(state,{instanceId,writer:taskId,generation:5,retained:true});
  await assert.rejects(run);assert.equal(calls,2);
});
