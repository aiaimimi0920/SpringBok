import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashBytes } from '../src/sba/pipeline.mjs';
import { executeApplication } from '../sdk/application.mjs';
import { previewManifest,previewRequest } from './sba-preview-fixture.mjs';
import { validateResult } from '../src/sba/contract.mjs';
const manifest=previewManifest(),{context:unused,...sample}=previewRequest();
const request={...sample,action:'deploy',previous:null};
const versions=[{key:'target-0',versionDigest:'a'.repeat(64)}];
const verify=()=>({checks:[{id:'ready',passed:true}]});
const invoke=(steps,checkpoint=async()=>{})=>executeApplication({manifest,request,adapter:{deploy:{steps,verify}},checkpoint});

test('only an acknowledged unknown write can carry a declared application classification',async()=>{
  const call=(run,checkpoint=async()=>{})=>executeApplication({manifest,request,checkpoint,adapter:{deploy:{verify,
    writeFailureCodes:['SYNC_UNKNOWN'],steps:[{id:'write',probe:()=>versions,run}]}}});
  const fault=ctx=>ctx.unconfirmed('SYNC_UNKNOWN');
  const result=await call(fault);
  assert.equal(result.status,'unknown');assert.equal(result.diagnostics.providerCode,'SYNC_UNKNOWN');
  assert.equal(result.errorCode,'SDK_WRITE_UNCONFIRMED');assert.equal(result.diagnostics.retryable,false);
  for(const blocked of [await call(ctx=>ctx.unconfirmed('RAW_SECRET')),await call(()=>{throw Error('SYNC_UNKNOWN');}),
    await call(fault,async e=>{if(e.status==='unknown')throw Error('lost');})]){
    assert.equal(blocked.status,'unknown');assert.equal(blocked.diagnostics.providerCode,undefined);
    assert.ok(!JSON.stringify(blocked).includes('RAW_SECRET'));
  }
});

test('no effect failures can be reviewed; interrupted writes and missing ACKs are never replayable',async()=>{
  let writes=0;const failure=()=>{throw Error('sensitive failure text');};
  const write={id:'change',probe:()=>versions,run:()=>{writes++;failure();}};
  const pure=await invoke([{id:'read',readOnly:true,run:failure},write]);
  assert.equal(pure.status,'failed');assert.equal(pure.diagnostics.retryable,true);
  const lost=await invoke([write],failure);assert.equal(writes,0);assert.equal(lost.status,'unknown');
  const events=[];
  const effect=await invoke([write,{...write,id:'next'}],async event=>events.push(event));
  assert.equal(writes,1);assert.equal(effect.status,'unknown');assert.equal(effect.diagnostics.retryable,false);
  assert.equal(effect.diagnostics.effects,'POSSIBLE');assert.deepEqual(events.map(e=>e.status),['started','unknown']);
  assert.ok(!JSON.stringify([pure,lost,effect]).includes('sensitive'));
  assert.throws(()=>validateResult({...pure,diagnostics:{runner:{checkoutMs:0,artifactsMs:-1}}},request));
});
test('loss of completion ACK blocks subsequent writes and verification cannot manufacture success',async()=>{
  let writes=0;
  const step={id:'first',probe:()=>versions,run:()=>writes++};
  const result=await invoke([step,{...step,id:'later'}],async e=>{if(e.sequence===2)throw Error();});
  assert.equal(writes,1);assert.equal(result.status,'unknown');assert.equal(result.diagnostics.effects,'POSSIBLE');
  const failed=await executeApplication({manifest,request,adapter:{deploy:{steps:[],verify:()=>({checks:[]})}}});
  assert.equal(failed.status,'failed');assert.equal(failed.diagnostics.category,'VERIFICATION_FAILURE');
});
test('resume requires exact owner, version inventory and ordered frontier, does not repeat confirmed work',async()=>{
  const hash='a'.repeat(64),parentTaskId='dc-'+'1'.repeat(32);
  const context={mode:'resume',instanceId:parentTaskId,parentTaskId,parentRunId:31,requestDigest:hash,resultDigest:hash,journalDigest:hash,
    inventoryDigest:hash,evidenceDigest:hash,lockDigest:hash,stage:'second',completed:['first'],versions};
  const input={...request,action:'recover',previous:{sourceSha:request.sourceSha,applicationVersion:request.applicationVersion},context};
  let writer=parentTaskId,observed=versions;const seen=[];
  const resume={reconcile:()=>({writer,versions:observed}),steps:['first','second'].map(id=>({id,probe:()=>versions,run:ctx=>seen.push([id,ctx.operationId])})),
    verify:()=>({checks:['lock-owner-verified','resource-versions-verified','data-preserved','service-ready','lock-released','resume-completed'].map(id=>({id,passed:true}))})};
  const run=()=>executeApplication({request:input,manifest:{...manifest,actions:{...manifest.actions,recover:{timeoutSeconds:60}}},
    adapter:{recovery:{resume}},checkpoint:async()=>{}});
  assert.equal((await run()).status,'unknown');writer=request.taskId;observed=[];
  assert.equal((await run()).status,'unknown');assert.equal(seen.length,0);observed=versions;
  const result=await run();assert.equal(result.status,'succeeded');assert.equal(seen.length,1);
  assert.equal(seen[0][0],'second');assert.equal(result.diagnostics.stages[1].status,'skipped');
});
test('publisher receives the verified byte snapshot even if the artifact path changes',async t=>{
  const dir=await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(),'sba-sdk-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'module-web'),bytes=Buffer.from('original'),h='1'.repeat(64);
  const pipeline={lockDigest:h,argumentsDigest:h,toolchainDigest:h,architecture:'portable',
    modules:[{id:'web',kind:'pages',version:'v1',compatibility:h,dependsOn:[]}]};
  const executionPlan={buildKey:h,runId:6,observationDigest:null,skip:[],artifacts:[{id:'web',sha256:await hashBytes(bytes),size:bytes.length}]};
  const received=[];
  const deploy={validatePlan:async()=>{await writeFile(path,'replaced');return true;},probe:()=>versions,
    publish:(_ctx,_m,data)=>received.push(data),verify:()=>({checks:['plan-applied','modules-verified'].map(id=>({id,passed:true}))})};
  const run=()=>executeApplication({manifest:{...manifest,pipeline},request:{...request,executionPlan},environment:{SBA_BUILD_DIR:dir},
    checkpoint:async()=>{},adapter:{deploy}});
  await writeFile(path,bytes);
  assert.equal((await run()).status,'succeeded');
  assert.equal((await run()).diagnostics.category,'BUILD_FAILURE');
  assert.deepEqual(received,[bytes]);
});
test('data-only pipeline excludes attested modules and serializes writes behind live revalidation',async()=>{
  const h='1'.repeat(64),pipeline={lockDigest:h,argumentsDigest:h,toolchainDigest:h,architecture:'portable',
    modules:['edge','feed','sync'].map(id=>({id,kind:id==='edge'?'runtime':'data',version:'v2',dependsOn:[],compatibility:h}))};
  const executionPlan={buildKey:h,runId:6,observationDigest:h,skip:['edge'],artifacts:[{id:'edge',sha256:h,size:1}]};
  const trace=[];let live=false;
  const update={prepare:({module})=>trace.push('prepare-'+module.id),validatePlan:()=>live,probe:()=>versions,
    publish:async(ctx,m)=>{trace.push(m.id);await new Promise(r=>setImmediate(r));trace.push('done-'+m.id);},
    verify:()=>({checks:['backup-created','data-preserved','plan-applied','modules-verified'].map(id=>({id,passed:true}))})};
  const run=()=>executeApplication({manifest:{...manifest,pipeline},request:{...sample,action:'update',executionPlan},checkpoint:async()=>{},adapter:{update}});
  assert.equal((await run()).status,'failed');assert.deepEqual(trace,['prepare-feed','prepare-sync']);
  live=true;trace.length=0;assert.equal((await run()).status,'succeeded');
  assert.deepEqual(trace,['prepare-feed','prepare-sync','feed','done-feed','sync','done-sync']);
});
