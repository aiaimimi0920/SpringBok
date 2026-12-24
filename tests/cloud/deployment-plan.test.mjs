import test from 'node:test';
import assert from 'node:assert/strict';
import { deploymentFixture } from './deployment-fixture.mjs';
import { fakeToken } from './connections-fixture.mjs';
import { connectedFixture } from './connected-fixture.mjs';
import { mockPreflight, preflightBindings } from './preflight-fixture.mjs';
test('preflight is read-only, bound to confirmation, checked before reservation and not replayed for an accepted task',async()=>{
  const {f,state,input,post,preview,submit,machine}=await connectedFixture(preflightBindings);try{
    const proof=mockPreflight(state);
    const rejected=async(response,code)=>{const r=await response;assert.equal(r.status,409,r.text);assert.equal(r.json().error,code);assert.ok(!r.text.includes(fakeToken));};
    state.workflowMode='120000';await rejected(post(input),'preflight-unavailable');state.workflowMode='100644';
    state.missingProof=true;await rejected(post(input),'preflight-required');state.missingProof=false;
    proof.conclusion='failure';await rejected(post(input),'preflight-not-passed');
    proof.conclusion='success';const signed=await preview();
    assert.equal(signed.plan.application.preflight.runId,1234);assert.equal(signed.plan.application.preflight.sourceSha,input.sourceSha);
    proof.id++;assert.equal((await submit(signed)).status,409);proof.id--;
    proof.conclusion='failure';await rejected(submit(signed),'preflight-not-passed');
    assert.equal(state.dispatches,0);assert.ok(state.requests.every(r=>r.method==='GET'));
    proof.conclusion='success';const accepted=await submit(signed);assert.equal(accepted.status,200,accepted.text);
    assert.equal(state.dispatches,1);assert.equal(Object.hasOwn(state.request,'preflight'),false);
    await f.restart();proof.conclusion='failure';assert.equal((await submit(signed)).status,200);
    assert.equal(state.dispatches,1);assert.equal((await machine()).status,200);
  }finally{await f.close();}
});
test('scoped pilot checks the environment again at submit without blocking the legacy service',async()=>{
  const policy=JSON.parse(preflightBindings.SBA_PREFLIGHT_POLICY);
  policy.mode='selected';policy.repositories[0].environment='pilot';
  const {f,state,input,post,submit}=await connectedFixture({SBA_PREFLIGHT_POLICY:JSON.stringify(policy)});
  try{
    const proof=mockPreflight(state),pilot={...input,environment:'pilot'};
    proof.conclusion='failure';
    const legacy=await post(input);assert.equal(legacy.status,200,legacy.text);
    assert.equal(legacy.json().plan.application.preflight,undefined);
    assert.equal((await post(pilot)).json().error,'preflight-not-passed');
    proof.conclusion='success';const signed=await post(pilot);assert.equal(signed.status,200,signed.text);
    assert.equal(signed.json().plan.application.preflight.runId,proof.id);
    proof.conclusion='failure';assert.equal((await submit(signed.json())).json().error,'preflight-not-passed');
    assert.equal(state.dispatches,0);
  }finally{await f.close();}
});
test('fixed-SHA declaration produces source- and revision-bound public preview without dispatch',async()=>{
  const {f,state,input,post,resource}=await deploymentFixture();try{
    const app=await post({action:'application',github:input.github,sourceSha:input.sourceSha});assert.equal(app.status,200,app.text);assert.equal(app.json().repository,'owner/repo');
    const r=await post(input);assert.equal(r.status,200,r.text);const plan=r.json().plan;
    assert.equal(plan.configuration.accountId,'a'.repeat(32));assert.equal(plan.configuration.database.id,resource.remoteId);assert.equal(plan.policy.github.applicationRepository,'owner/repo');assert.equal(plan.policy.github.repository,'owner/executor');assert.equal(r.json().executionEnabled,false);
    assert.ok(!r.text.includes(fakeToken));assert.ok(state.requests.every(r=>r.method==='GET'));
    state.symlink=true;assert.equal((await post(input)).status,409);
  }finally{await f.close();}
});
test('preview rejects foreign/stale resources, changed connection, secrets and forged identity',async()=>{
  const {f,session,input,post}=await deploymentFixture();try{
    for(const patch of [{sourceSha:'main'},{owner:'forged'},{resources:{database:{id:input.resources.database.id,revision:9}}},{values:{...input.values,vars:{API_TOKEN:'secret'}}}])assert.equal((await post({...input,...patch})).status,409);
    assert.equal((await f.call('/api/admin/deployments/plan',{body:input})).status,403);
    assert.equal((await f.call('/api/admin/deployments/plan',{...session,token:f.jwt({sub:'other-owner'}),body:input})).status,403);
    const disabled=await f.call('/api/admin/connections',{...session,body:{action:'disable',...input.cloudflare}});assert.equal(disabled.status,200);
    const unavailable=await post(input);assert.equal(unavailable.status,409);assert.equal(unavailable.json().error,'connection-unavailable');
  }finally{await f.close();}
});
