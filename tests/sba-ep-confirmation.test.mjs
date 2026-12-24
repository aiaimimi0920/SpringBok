import test from 'node:test';
import assert from 'node:assert/strict';
import {canonicalSba, sbaDigest} from '../cloud/sba-control.mjs';
import {frontier} from '../cloud/engine-adapter.mjs';
import {selectTarget} from '../pilots/easyproxy/engine.mjs';
import {confirmation} from '../pilots/easyproxy/confirmation.mjs';

const task=n=>'dc-'+String(n).repeat(32), d='a'.repeat(64),run='b'.repeat(32),sourceSha='a'.repeat(40);
const repository='aiaimimi0920/easyproxy',environment='service-test',instanceId=task(1);
const inventory=['resource-database','resource-artifacts',...Array.from({length:5},(_,i)=>'target-'+i)].map(key=>({key}));
const config={instanceId,environment,inventoryDigest:d,approvedEdgeSha256:d,accountId:run,bucketName:'test-store',workerName:'test-edge',inventory};
const parent={instanceId,parentTaskId:task(2),parentRunId:1,inventoryDigest:await sbaDigest(inventory),requestDigest:d,resultDigest:d,journalDigest:d};
const events=[{id:'rebind-and-refresh',status:'started',effects:'POSSIBLE',resources:[]}];
const base=`_sba/operations/${run}/`,control='_sba/control-v1.json',stable='manifests/stable.json';
const release={sourceSha,applicationVersion:'1.2.1'};
const edge=async r=>assert.deepEqual(r,release);
async function fixture(){
  const map=new Map(),writes=[];
  const set=async(key,data)=>{const raw=canonicalSba(data),hash=await sbaDigest(raw);
    const bytes=new TextEncoder().encode(raw);
    map.set(key,{size:bytes.length,httpEtag:`"${hash.slice(0,32)}"`,arrayBuffer:async()=>bytes.buffer});return hash;};
  const state={schemaVersion:1,identity:{repository,environment,accountId:run,bucket:config.bucketName,purpose:'production'},
    active:release,inventoryDigest:d,writer:null,retired:false,revision:run};
  const hash=await set(control,state),manifest=await set(stable,{run_id:run});
  const audit=await set(base+'aggregator-audit-result.json',{cleanupConfirmed:true,operationId:run,compatProbeOk:true,invalidUriCount:0});
  const proof=await set(base+'business-result.json',{run,receipt:d,mac:d,live:d,manifest,audit,etag:map.get(stable).httpEtag});
  await set(base+'deployment-result.json',{parentTaskId:task(2),inventory:d,state:hash,proof,tag:d,release,
    checks:['backup-created','data-preserved','service-ready','suite-published']});
  const bucket={get:async k=>map.get(k),head:async k=>map.get(k)??null,async put(k,v,opts){
    assert.deepEqual(opts,{onlyIf:{etagDoesNotMatch:'*'}});if(map.has(k))return null;
    writes.push(k);await set(k,JSON.parse(v));return map.get(k);
  }};
  const inspect=(change={})=>confirmation('inspect',{repository,environment,parent,inventory,sourceSha,events,...change},config,bucket,edge);
  const observation=await inspect();
  const {stage,completed,modes}=frontier({request:{taskId:task(2)},status:'unknown'},events,observation,inventory.map(i=>i.key));
  assert.deepEqual(modes,['recover']);
  const context={...parent,mode:'recover',stage,completed,versions:observation.versions,lockDigest:observation.lockDigest,
    evidenceDigest:await sbaDigest({parent,observation})};
  const transfer=(change={})=>confirmation('transfer',{repository,sourceSha,context:{...context,...change},taskId:task(3),runId:2},config,bucket,edge);
  return {inspect,transfer,writes,set,state,map};
}
test('a terminal confirmation is a one-shot CAS, not a write to the suite lock',async()=>{
  const f=await fixture();
  for(const change of [{mode:'resume'},{lockDigest:d},{evidenceDigest:d},{versions:[]},{parentTaskId:task(7)}])
    await assert.rejects(f.transfer(change));
  for(const change of [{environment:'other'},{events:[]},{inventory:[]},{sourceSha:'f'.repeat(40)}])await assert.rejects(f.inspect(change));
  assert.equal((await f.transfer()).writer,task(3));await assert.rejects(f.transfer());await assert.rejects(f.inspect());
  assert.deepEqual(f.writes,[base+'confirmation-owner.json']);
});
test('busy, ABA, manifest drift and missing proof are not recoverable',async()=>{
  for(const change of [f=>f.set(control,{...f.state,writer:{}}),f=>f.set(control,{...f.state,revision:'c'.repeat(32)}),
    f=>f.set(stable,{run_id:run,changed:true}),f=>f.map.delete(base+'business-result.json')]){
    const f=await fixture();await change(f);await assert.rejects(f.transfer());assert.deepEqual(f.writes,[]);
  }
});
test('production and pilot bindings must not alias',()=>{
  const env={EP_TARGET:JSON.stringify(config),EP_PRODUCTION_TARGET:JSON.stringify(config)};
  assert.throws(()=>selectTarget(env,instanceId));
  env.EP_PRODUCTION_TARGET=JSON.stringify({...config,instanceId:task(9),environment:'prod',workerName:'prod-edge',bucketName:'prod-store'});
  env.EP_PRODUCTION_WORKER_READ_TOKEN='production-fixture';
  assert.equal(selectTarget(env,task(9)).token,'production-fixture');assert.equal(selectTarget(env,instanceId).token,undefined);
  assert.throws(()=>selectTarget(env,task(8)));
});
