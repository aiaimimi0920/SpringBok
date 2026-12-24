import assert from 'node:assert/strict';
import test from 'node:test';
import { serviceFixture,updatedSha } from './service-fixture.mjs';
import { previewManifest } from '../sba-preview-fixture.mjs';
import { preflightBindings,mockPreflight } from './preflight-fixture.mjs';
import { publishBuild,loadArtifact } from '../../sdk/builds.mjs';

test('explicit preflight: only pinned tag, lost dispatch response is not replayed',async()=>{
  const {state,f,input,github,service}=await serviceFixture({...preflightBindings,ENABLE_SBA_PREFLIGHT_DISPATCH:'yes'});
  try {
    const proof=mockPreflight(state), prior=state.provider, sourceSha=input.sourceSha;
    const body={github,repository:'owner/repo',sourceSha};
    state.missingProof=true;
    let count=0, sha=updatedSha;
    state.provider=async(req,ctx)=>{
      const path=new URL(req.url).pathname;
      if(path.endsWith('/actions/workflows/314'))return Response.json({id:314,path:'.github/workflows/sba-preflight.yml',state:'active'});
      if(path.endsWith('/git/ref/tags/sba-preflight-'+sourceSha))return Response.json({ref:'refs/tags/sba-preflight-'+sourceSha,object:{type:'commit',sha}});
      if(path.endsWith('/314/dispatches')){
        assert.deepEqual(await req.json(),{ref:'sba-preflight-'+sourceSha,return_run_details:true});count++;
        return new Response(null,{status:503});
      }
      return prior(req,ctx);
    };
    assert.equal((await service('application',body)).json().ensurePreflight,true);
    assert.equal((await service('preflight',body)).status,409);assert.equal(count,0);
    sha=sourceSha;
    for(let i=0;i<2;i++)assert.equal((await service('preflight',body)).json().status,'unconfirmed');
    assert.equal(count,1);
    state.missingProof=false;proof.conclusion='failure';
    assert.equal((await service('preflight',body)).json().status,'failed');
    proof.conclusion='success';assert.equal((await service('preflight',body)).json().status,'passed');
    assert.equal(count,1);assert.equal(state.dispatches,0);
  }finally{await f.close();}
});

test('workerd: pinned R2 builds, OIDC download, verified skips and drift before permit',async()=>{
  const {f,state,service,submit,machine,receipt,api,input,github}=await serviceFixture(preflightBindings);
  try {
    const h='1'.repeat(64), pipeline={lockDigest:h,toolchainDigest:h,argumentsDigest:h,architecture:'portable',modules:[
      {id:'edge',kind:'runtime',version:'v1',compatibility:h,dependsOn:[]},
      {id:'feed',kind:'data',version:'d1',compatibility:h,dependsOn:['edge']},
      {id:'web',kind:'pages',version:'v2',compatibility:h,dependsOn:[]}]};
    state.manifestOverride={schemaVersion:3,actions:previewManifest().actions,pipeline};
    const proof=mockPreflight(state), draft={...input,github,repository:'owner/repo'};
    const identity={...JSON.parse(preflightBindings.SBA_PREFLIGHT_POLICY).repositories[0],sourceSha:draft.sourceSha,runId:proof.id,pipeline};
    assert.equal((await service('plan',draft)).json().error,'build-proof-unavailable');
    const bucket=await f.mf.getR2Bucket('SBA_BUILDS'),files={edge:Uint8Array.of(1,2),web:Uint8Array.of(3)};
    await assert.rejects(publishBuild(bucket,identity,{...files,feed:files.web}));
    await publishBuild(bucket,identity,files);
    await publishBuild(bucket,identity,files);
    await assert.rejects(publishBuild(bucket,identity,{...files,edge:files.web}));
    await assert.rejects(loadArtifact(bucket,{...identity,runId:5},'edge'));
    assert.deepEqual(await loadArtifact(bucket,identity,'edge'),files.edge);
    const first=(await service('plan',draft)).json();
    assert.deepEqual(first.plan.application.executionPlan.skip,[]);
    assert.equal((await submit(first)).status,200);
    const artifact=id=>machine('source',{body:JSON.stringify({taskId:state.request.taskId,requestDigest:state.digest,artifact:id})});
    assert.deepEqual(new Uint8Array(await (await artifact('web')).arrayBuffer()),files.web);
    assert.equal((await artifact('feed')).status,403);
    const permit=await(await machine()).json();
    assert.equal((await artifact('web')).status,403);
    receipt(permit,'succeeded',{checks:['modules-verified','plan-applied'].map(id=>({id,passed:true}))});
    assert.equal((await api('reconcile',{taskId:first.taskId})).json().job.status,'succeeded');
    proof.id++;
    await publishBuild(bucket,{...identity,sourceSha:updatedSha,runId:proof.id},files);
    let changed='edge';
    f.engine=async req=>{
      const {nonce,binding,input}=await req.json();
      return Response.json({nonce,binding,output:input.modules.map(({id,version,compatibility})=>({id,version,compatibility,
        verified:id!==changed,sha256:input.artifacts.find(a=>a.id===id)?.sha256??null}))});
    };
    const next={...draft,sourceSha:updatedSha,instance:{id:first.taskId,previousTaskId:first.taskId}};
    const second=(await service('plan',next)).json();
    assert.deepEqual(second.plan.application.executionPlan.skip,['web']);
    assert.equal((await submit(second)).status,200);
    assert.equal((await artifact('web')).status,403);
    changed='web';assert.equal((await machine()).status,403);
    const stats=(await service('performance',{})).json();
    assert.equal(stats.included,2);assert.equal(stats.projects.length,1);
    const [row]=stats.projects;
    assert.equal(row.firstSuccess,1);assert.equal(row.hits,1);assert.equal(row.lookups,1);
    assert.equal(row.measured,1);assert.ok(row.p50>0);assert.equal(row.p95,row.p50);
    assert.ok(!JSON.stringify(stats).includes(permit.permitId));
  } finally {await f.close();}
});
