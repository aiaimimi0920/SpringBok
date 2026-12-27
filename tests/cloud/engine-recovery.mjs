import test from 'node:test';
import assert from 'node:assert/strict';
import { serviceFixture } from './service-fixture.mjs';
import { previewManifest } from '../sba-preview-fixture.mjs';
import { frontier } from '../../cloud/engine-adapter.mjs';

const hash = n => String(n).repeat(64);
const resources = [{key:'target-0',versionDigest:hash(1)}];
const diagnostics = { failedStep:'edge-publish', category:'PROVIDER_FAILURE', effects:'NONE', retryable:true, recovery:'RETRY_AFTER_REVIEW' };
const live = { writer:null, quiescent:true, disposition:'unchanged', rollbackSha:null, versions:resources, lockDigest:hash(2) };
test('no boolean replay: verified frontier separates retry, resume, partial recovery and rollback',()=>{
  const job={status:'failed',request:{taskId:'task',action:'update',previous:{sourceSha:'b'.repeat(40)}},result:{diagnostics}};
  const modes=(events,extra={})=>frontier(job,events,{...live,...extra},['target-0']).modes;
  assert.deepEqual(modes([]),['retry']);
  const events=[{id:'backup',status:'succeeded',effects:'COMMITTED',resources},{id:'edge-publish',status:'failed',effects:'NONE',resources}];
  assert.deepEqual(modes(events),['resume']);
  assert.deepEqual(modes(events,{versions:[{...resources[0],versionDigest:hash(3)}]}),[]);
  job.status='unknown'; assert.deepEqual(modes([]),[]);
  assert.deepEqual(modes(events,{disposition:'partial'}),['recover']);
  assert.deepEqual(modes(events,{disposition:'conflict'}),[]);
  assert.deepEqual(modes(events,{quiescent:false}),[]);
  assert.deepEqual(modes([],{rollbackSha:'b'.repeat(40)}),['rollback']);
  assert.throws(()=>modes([],{writer:'another'})); assert.throws(()=>modes([],{versions:[]}));
});

for (const lose of [false,true]) test(`workerd: inspected same-release recovery, single conditional transfer, lost=${lose}`,async()=>{
  const {f,state,service,submit,machine,receipt,api,input,github}=await serviceFixture({ENABLE_SERVICE_RECOVERY:'yes'});
  try {
    state.manifestOverride={schemaVersion:3,actions:{...previewManifest().actions,recover:{timeoutSeconds:120}}};
    const first=(await service('plan',{...input,github,repository:'owner/repo'})).json();
    assert.equal((await submit(first)).status,200);
    const permit=await(await machine()).json(), taskId=first.taskId;
    const heartbeat=permitId=>machine('heartbeat',{body:JSON.stringify({taskId,requestDigest:permit.requestDigest,permitId})});
    assert.equal((await heartbeat(hash(9))).status,403);
    assert.equal((await heartbeat(permit.permitId)).status,200);
    assert.ok((await api('state',{taskId})).json().engine.heartbeat);
    receipt(permit,'failed',{errorCode:'EDGE_UNAVAILABLE',diagnostics});
    assert.equal((await api('reconcile',{taskId})).json().job.status,'failed');
    assert.equal((await heartbeat(permit.permitId)).status,403);
    let transfers=0, lockDigest=live.lockDigest;
    f.engine=async request=>{
      const {nonce,binding,input}=await request.json();
      assert.ok(!JSON.stringify(input).includes(permit.permitId));
      const reply=output=>Response.json({nonce,binding,output});
      if(request.url.endsWith('/inspect'))return reply({...live,lockDigest,versions:input.inventory.map(({key})=>({key,versionDigest:hash(1)}))});
      assert.ok(request.url.endsWith('/transfer'));transfers++;
      assert.equal(input.context.lockDigest,lockDigest);
      if(lose)return new Response(null,{status:412});
      return reply({writer:input.taskId,priorDigest:lockDigest,lockDigest:hash(4)});
    };
    const ids={instanceId:taskId,previousTaskId:taskId};
    state.runStatus='in_progress';assert.equal((await service('inspect',ids)).json().state,'RUNNING');
    state.runStatus='completed';const checked=await service('inspect',ids);
    assert.equal(checked.status,200,checked.text); assert.deepEqual(checked.json().modes,['retry']);
    const draft={...ids,action:'recover',mode:'retry',evidenceDigest:checked.json().evidence.evidenceDigest};
    assert.equal((await service('plan',{...draft,mode:'resume'})).status,409);
    const preview=await service('plan',draft);assert.equal(preview.status,200,preview.text);
    const plan=preview.json();lockDigest=hash(3);assert.equal((await submit(plan)).status,409);lockDigest=hash(2);
    const prior=state.provider, originalRun=await (await prior(new Request('https://api.github.com/repos/owner/executor/actions/runs/456',{headers:{authorization:'Bearer synthetic-executor'}}))).json();
    let reads=0;
    state.provider=async(req,ctx)=>{
      if(state.dispatches===2 && req.url.endsWith('/actions/runs/456') && ++reads===2) return Response.json(originalRun);
      return prior(req,ctx);
    };
    const submitted=await Promise.all([submit(plan),submit(plan)]);
    assert.ok(submitted.some(r=>r.status===200),JSON.stringify(submitted));assert.equal(state.dispatches,2);
    assert.equal((await service('inspect',ids)).status,409);
    const response=await machine();assert.equal(response.status,lose?403:200);assert.equal(transfers,1);
    // Read the permit from the issuing worker before restart closes its response stream.
    const current=lose?null:await response.json();
    assert.equal((await machine()).status,403);assert.equal(transfers,1);
    await f.restart();
    const next=(await api('state',{taskId:plan.taskId})).json();
    assert.deepEqual(next.engine.history.map(e=>e.phase),lose?['intent']:['intent','transferred']);
    assert.equal((await api('state',{taskId})).json().job.status,'failed');
    if(lose)return;
    assert.equal(current.request.sourceSha,permit.request.sourceSha);
    receipt(current,'succeeded',{checks:['lock-owner-verified','resource-versions-verified','data-preserved','service-ready','lock-released','retry-completed'].map(id=>({id,passed:true}))});
    assert.equal((await api('reconcile',{taskId:plan.taskId})).json().job.status,'succeeded');
  }finally{await f.close();}
});
