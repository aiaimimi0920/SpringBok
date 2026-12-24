import assert from 'node:assert/strict';
import test from 'node:test';
import engine, {edge,modules,singleModule} from '../pilots/easyproxy/engine.mjs';
import publisher,{publishEdge} from '../pilots/easyproxy/publish.mjs';
import {sbaDigest} from '../cloud/sba-control.mjs';
import {modulePlan,recheckModules} from '../cloud/module-plan.mjs';
import {loadArtifact,publishBuild} from '../sdk/builds.mjs';
import {hashBytes} from '../src/sba/pipeline.mjs';

const bytes=new TextEncoder().encode('export default {};\r\n');
const expectedSha256=await hashBytes(bytes), sourceSha='b'.repeat(40);
const rule={repository:'aiaimimi0920/EasyProxy',repositoryId:1222277215,workflowId:396627278,workflowBlobSha:'c'.repeat(40)};
const pipeline={architecture:'linux-x64',lockDigest:'d'.repeat(64),argumentsDigest:'e'.repeat(64),toolchainDigest:'a'.repeat(64),
  modules:[{...edge,kind:'runtime',dependsOn:[]}]};
const repo={id:rule.repositoryId,full_name:rule.repository};
const approval={sourceSha,expectedSha256,approvedRunId:42,pipelineDigest:await sbaDigest(pipeline)};
function fixture() {
  const writes=new Map();
  const bucket={async put(key,body,options){
    assert.deepEqual(options.onlyIf,{etagDoesNotMatch:'*'});
    if(writes.has(key))return null;
    writes.set(key,body);return {key};
  },async get(key){const body=writes.get(key);return {size:body.length,json:async()=>JSON.parse(body),arrayBuffer:async()=>body};}};
  const run={id:42,repository:repo,head_repository:repo,workflow_id:rule.workflowId,head_sha:sourceSha,run_attempt:1,
    path:'.github/workflows/sba-preflight.yml',pull_requests:[],event:'workflow_dispatch',status:'completed',conclusion:'success',
    created_at:new Date().toISOString().slice(0,19)+'Z'};
  const artifact={expired:false,digest:'sha256:'+expectedSha256,size_in_bytes:bytes.length,
    workflow_run:{id:42,repository_id:repo.id,head_repository_id:repo.id,head_sha:sourceSha}};
  const client={readManifest:async()=>({id:'easyproxy-cloud',schemaVersion:3,pipeline}),
    preflightEvidence:async()=>({blob:rule.workflowBlobSha,runs:{total_count:1,workflow_runs:[run]}}),preflightArtifact:async()=>artifact};
  return {args:{client,rule,...approval,bytes,bucket},run,artifact,writes};
}
test('publisher requires original run and identical raw bytes, indexes last and never overwrites',async()=>{
  const {args,writes}=fixture();const key=await publishEdge(args);
  assert.deepEqual([...writes.keys()],[`objects/${expectedSha256}`,`builds/${key}`]);
  assert.equal(await publishEdge(args),key);
  assert.deepEqual(await loadArtifact(args.bucket,{...rule,sourceSha,runId:42,pipeline},edge.id),bytes);
  for(const change of [f=>f.run.run_attempt++,f=>f.run.head_sha='0'.repeat(40),f=>f.artifact.expired=true,
    f=>f.artifact.workflow_run.id++,f=>f.artifact.workflow_run.head_repository_id++,f=>f.artifact.digest='sha256:'+'0'.repeat(64),
    f=>f.args.approvedRunId++,f=>f.args.pipelineDigest='0'.repeat(64),f=>f.args.bytes=new Uint8Array(10)]){
    const f=fixture();change(f);await assert.rejects(publishEdge(f.args));assert.equal(f.writes.size,0);
  }
});

test('private publisher never takes approval from the request',async()=>{
  const request=new Request('https://publisher.invalid/edge',{method:'POST',body:JSON.stringify(approval)});
  assert.equal((await publisher.fetch(request,{})).status,403);
});

const config={instanceId:'dc-'+'1'.repeat(32),environment:'main',configurationDigest:'2'.repeat(64),
  accountId:'3'.repeat(32),workerName:'approved-edge',bucketName:'approved-store',inventoryDigest:'4'.repeat(64)};
const input={instanceId:config.instanceId,environment:'main',configurationDigest:config.configurationDigest,
  repository:rule.repository,modules:[{...pipeline.modules[0],version:'untrusted'}]};
const wire=Buffer.concat([Buffer.from('--abc\r\nContent-Disposition: form-data; name="edge.mjs"\r\n\r\n'),bytes,Buffer.from('\r\n--abc--\r\n')]);
function provider(change) {
  let reads=0;
  return async (url,options)=>{
    assert.equal(options.redirect,'manual');assert.ok(url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${config.accountId}/workers/scripts/approved-edge`));
    if(!url.endsWith('/settings'))return new Response(wire);
    const sha=change && reads++?'9'.repeat(40):sourceSha;
    return Response.json({success:true,result:{compatibility_date:'2025-01-15',observability:{enabled:true},
      tags:[`easyproxy-sba:${config.inventoryDigest}`,`easyproxy-sha:${sha}`,'easyproxy-version:1.1.2'],
      bindings:[{type:'r2_bucket',name:'AGGREGATOR_STORE',bucket_name:config.bucketName},{type:'secret_text',name:'ECH_TOKEN'},
        ...Object.entries({SBA_PURPOSE:'production',SBA_RELEASE_VERSION:'1.1.2',SBA_RELEASE_SHA:sha}).map(([name,text])=>({name,text,type:'plain_text'}))]}});
  };
}
test('edge reads the pinned provider, not the requested ABI, and refuses mixed versions, unrelated targets or transfer',async()=>{
  assert.deepEqual(await modules(input,config,'fixture',provider(false)),[{...edge,sha256:expectedSha256,verified:true}]);
  await assert.rejects(modules(input,config,'fixture',provider(true)));
  await assert.rejects(modules({...input,configurationDigest:'a'.repeat(64)},config,'fixture',provider(false)));
  assert.throws(()=>singleModule(Buffer.concat([wire,wire]),'abc'));
  assert.equal((await engine.fetch(new Request('https://engine.invalid/transfer',{method:'POST'}),{})).status,403);
});

test('publisher -> control plan -> independent provider -> before-permit recheck',async()=>{
  const {args}=fixture();const key=await publishEdge(args);
  const env={SBA_BUILDS:args.bucket,SBA_PREFLIGHT_POLICY:JSON.stringify({mode:'selected',repositories:[rule]})};
  const plan={configuration:{},policy:{environment:config.environment},operation:{action:'update',instanceId:config.instanceId,
    previousTaskId:'dc-'+'2'.repeat(32),previousResultDigest:'0'.repeat(64)},application:{repository:rule.repository,sourceSha,
    manifest:{pipeline},preflight:{...rule,sourceSha,runId:42,createdAt:Date.now()}}};
  const full=await modulePlan(env,plan);assert.equal(full.buildKey,key);assert.deepEqual(full.skip,[]);
  const target={...config,configurationDigest:await sbaDigest(plan.configuration)};
  let drift=false;
  env.SBA_ENGINE={async fetch(url,options){
    const {nonce,binding,input}=JSON.parse(options.body);
    assert.equal(url,'https://engine.invalid/modules');assert.equal(binding,await sbaDigest(input));
    const output=await modules(input,target,'fixture',provider(false));
    if(drift)output[0].sha256='0'.repeat(64);
    return Response.json({nonce,binding,output});
  }};
  plan.application.executionPlan=await modulePlan(env,plan);
  assert.deepEqual(plan.application.executionPlan.skip,['edge-code']);
  await recheckModules(env,plan);drift=true;await assert.rejects(recheckModules(env,plan));
});

test('a second target uses its approved full build without changing the shared engine route',async()=>{
  const {args}=fixture();await publishEdge(args);
  const other={...rule,repository:'owner/second',repositoryId:23,workflowId:24};
  const target={...other,environment:'prod',moduleMode:'full'};
  const policy=JSON.stringify({mode:'selected',repositories:[rule,target]});
  let calls=0;
  const env={SBA_BUILDS:args.bucket,SBA_PREFLIGHT_POLICY:policy,SBA_ENGINE:{fetch(){calls++;throw Error('engine down');}}};
  const planFor=r=>({configuration:{},policy:{environment:'prod'},operation:{action:'update',instanceId:config.instanceId,
    previousTaskId:'dc-'+'2'.repeat(32),previousResultDigest:'0'.repeat(64)},application:{repository:r.repository,sourceSha,
    manifest:{pipeline},preflight:{...r,sourceSha,runId:42,createdAt:Date.now()}}});
  const plan=planFor(other);
  await assert.rejects(modulePlan(env,plan),/build-proof-unavailable/);
  const key=await publishBuild(args.bucket,{...other,sourceSha,runId:42,pipeline},{[edge.id]:bytes});
  plan.application.executionPlan=await modulePlan(env,plan);
  assert.deepEqual(plan.application.executionPlan,{buildKey:key,runId:42,skip:[],observationDigest:null,
    artifacts:[{id:edge.id,size:bytes.length,sha256:expectedSha256}]});
  await recheckModules(env,plan);
  await assert.rejects(modulePlan(env,{...plan,policy:{environment:'prod-other'}}),/preflight-required/);
  assert.equal(calls,0);
  await assert.rejects(modulePlan(env,planFor(rule)),/engine down/);
  env.SBA_PREFLIGHT_POLICY=JSON.stringify({mode:'selected',repositories:[rule,other]});
  await assert.rejects(recheckModules(env,plan),/engine down/);
  assert.equal(calls,2);
});
