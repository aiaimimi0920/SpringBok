import test from 'node:test';
import assert from 'node:assert/strict';
import { connectedFixture } from './connected-fixture.mjs';
import { fakeToken } from './connections-fixture.mjs';
import { serviceFixture, updatedSha } from './service-fixture.mjs';

test('independent exact-release verify preserves unknown receipt and claims, grants no deployment secrets, and survives restart',async()=>{
  const {f,state,api,preview,submit,machine,receipt,session}=await connectedFixture({ TEST_DENY_FULL_TASK_INDEX: 'yes' });
  try{
    const plan=await preview();assert.equal((await submit(plan)).status,200);
    const originalRequest=structuredClone(state.request);
    receipt(await(await machine()).json(),'unknown',{errorCode:'NACCOUNT_READINESS_FAILED'});
    const original=(await api('reconcile',{taskId:plan.taskId})).json();assert.equal(original.job.status,'unknown');
    const body={instanceId:plan.taskId,previousTaskId:plan.taskId};
    assert.equal((await f.call('/api/admin/deployments/verify',{token:session.token,body})).status,403);
    assert.equal((await f.call('/api/admin/deployments/verify',{...session,token:f.jwt({sub:'foreign'}),body})).status,403);
    assert.equal((await api('verify',{...body,previousTaskId:'dc-'+'a'.repeat(32)})).status,409);
    state.runStatus='in_progress';
    const [one,two]=await Promise.all([api('verify',body),api('verify',body)]);assert.equal(one.status,200);assert.equal(two.status,200);
    assert.equal(state.dispatches,2);assert.equal(state.request.action,'verify');
    assert.equal(state.request.sourceSha,originalRequest.sourceSha);assert.deepEqual(state.request.configuration,originalRequest.configuration);
    const verifyId=state.request.taskId;assert.notEqual(verifyId,plan.taskId);
    const permit=await(await machine()).json();assert.deepEqual(permit.secrets,{CLOUDFLARE_API_TOKEN:'verification-not-applicable'});assert.ok(!JSON.stringify(permit).includes(fakeToken));
    assert.equal((await machine()).status,403);
    receipt(permit);const ready=(await api('service-state',{instanceId:plan.taskId,reconcile:true})).json();
    assert.equal(ready.verification.status,'succeeded');assert.deepEqual(ready.job,original.job);assert.equal(ready.canUpdate,false);assert.equal(ready.canDelete,false);
    assert.equal(ready.verification.job.request.action,'verify');assert.equal(ready.canVerify,false);
    await f.restart();const restored=(await api('service-state',{instanceId:plan.taskId,reconcile:false})).json();assert.equal(restored.verification.status,'succeeded');assert.deepEqual(restored.job,original.job);
    assert.equal((await api('verify',body)).status,200);assert.equal(state.dispatches,2);
    const index=(await f.call('/api/admin/deployments/services',session)).json();assert.equal(index.services.length,1);assert.equal(index.services[0].taskId,plan.taskId);
  }finally{await f.close();}
});

test('failed verification does not promote unknown and active deployment cannot start verification',async()=>{
  const {f,state,api,preview,submit,machine,receipt}=await connectedFixture();
  try{
    const plan=await preview();assert.equal((await submit(plan)).status,200);
    const body={instanceId:plan.taskId,previousTaskId:plan.taskId};assert.equal((await api('verify',body)).status,409);
    receipt(await(await machine()).json(),'unknown');await api('reconcile',{taskId:plan.taskId});
    state.runStatus='in_progress';assert.equal((await api('verify',body)).status,200);
    receipt(await(await machine()).json(),'failed',{errorCode:'VERIFY_NOT_READY'});
    const result=(await api('service-state',{instanceId:plan.taskId,reconcile:true})).json();
    assert.equal(result.job.status,'unknown');assert.equal(result.verification.status,'failed');assert.equal(result.canUpdate,false);assert.equal(result.canDelete,false);
  }finally{await f.close();}
});

test('verification validates the current executor before reservation and keeps its pin across later rotations',async()=>{
  const {f,state,api,preview,submit,machine,receipt,auth}=await connectedFixture();
  try{
    const plan=await preview();assert.equal((await submit(plan)).status,200);
    const originalRequest=structuredClone(state.request);
    receipt(await(await machine()).json());
    const original=(await api('reconcile',{taskId:plan.taskId})).json();assert.equal(original.job.status,'succeeded');
    const body={instanceId:plan.taskId,previousTaskId:plan.taskId};
    f.bindings.SBA_CONNECTED_EXECUTOR_SHA='invalid';await f.restart();
    assert.equal((await api('verify',body)).status,409);assert.equal(state.dispatches,1);
    const parentNamespace=await f.mf.getDurableObjectNamespace('CONNECTED_TASKS');
    assert.equal(await parentNamespace.get(parentNamespace.idFromName('connected/v1/'+plan.taskId)).verification(auth.ownerId),null);
    const verificationSha='c'.repeat(40);
    f.bindings.SBA_CONNECTED_EXECUTOR_SHA=verificationSha;await f.restart();state.runStatus='in_progress';
    const results=await Promise.all([api('verify',body),api('verify',body)]);assert.ok(results.every(result=>result.status===200),JSON.stringify(results));
    assert.equal(state.dispatches,2);assert.equal(state.executorSha,verificationSha);
    assert.equal(state.request.action,'verify');assert.equal(state.request.sourceSha,originalRequest.sourceSha);
    assert.equal(state.request.repository,originalRequest.repository);assert.equal(state.request.environment,originalRequest.environment);
    assert.deepEqual(state.request.configuration,originalRequest.configuration);
    assert.deepEqual(state.request.previous,{sourceSha:originalRequest.sourceSha,applicationVersion:originalRequest.applicationVersion});
    const verifyId=state.request.taskId;
    f.bindings.SBA_CONNECTED_EXECUTOR_SHA='d'.repeat(40);await f.restart();
    const existing=await api('verify',body);assert.equal(existing.status,200,existing.text);assert.equal(existing.json().taskId,verifyId);
    assert.equal(state.dispatches,2);assert.equal(state.executorSha,verificationSha);
    const namespace=await f.mf.getDurableObjectNamespace('CONNECTED_TASKS'),child=namespace.get(namespace.idFromName('connected/v1/'+verifyId));
    const saved=(await child.bootstrap(auth.ownerId)).plan;
    assert.equal(saved.policy.github.executorSha,verificationSha);assert.equal(saved.verificationOf,plan.taskId);
    assert.equal(saved.operation.instanceId,plan.taskId);assert.equal(saved.operation.previousTaskId,plan.taskId);
    assert.deepEqual(saved.application,plan.plan.application);assert.deepEqual(saved.configuration,plan.plan.configuration);
    const permit=await machine();assert.equal(permit.status,200);
    receipt(await permit.json());
    const ready=(await api('service-state',{instanceId:plan.taskId,reconcile:true})).json();
    assert.equal(ready.verification.status,'succeeded');assert.deepEqual(ready.job,original.job);assert.equal(state.dispatches,2);
  }finally{await f.close();}
});

test('owner records current Workers separately from unknown update; stale evidence, forgery and competing confirmations fail closed', async () => {
  const { f, github, service, input, state, submit, machine, receipt, session, auth, resource } = await serviceFixture();
  try {
    const draft = { ...input, github, repository: 'owner/repo' };
    const first = (await service('plan', draft)).json(); assert.equal((await submit(first)).status, 200);
    receipt(await (await machine()).json()); await service('service-state', { instanceId: first.taskId, reconcile: true });
    const update = { ...draft, sourceSha: updatedSha, instance: { id: first.taskId, previousTaskId: first.taskId } };
    const next = (await service('plan', update)).json(); assert.equal((await submit(next)).status, 200);
    const ns = await f.mf.getDurableObjectNamespace('CONNECTED_TASKS');
    const job = await ns.get(ns.idFromName('connected/v1/' + next.taskId)).inspect(auth.ownerId);
    const deploymentId = '00000000-0000-0000-0000-000000000001', versionId = '00000000-0000-0000-0000-000000000002';
    const deployedAt = new Date(job.submittedAt).toISOString();
    receipt(await (await machine()).json(), 'unknown', { errorCode: 'NACCOUNT_PRESERVATION_FAILED' });
    const query = { instanceId: first.taskId, reconcile: true };
    const original = (await service('service-state', query)).json();
    const body = { instanceId: first.taskId, previousTaskId: next.taskId };
    assert.equal((await service('observe-plan', body)).status, 409);
    state.runStatus = 'in_progress';
    assert.equal((await service('verify', body)).status, 200);
    receipt(await (await machine()).json());
    const ready = (await service('service-state', query)).json();
    assert.equal(ready.verification.status, 'succeeded'); assert.equal(ready.canObserve, true); assert.equal(ready.observation, null);
    assert.equal((await f.call('/api/admin/deployments/observe-plan', { token: session.token, body })).status, 403);
    assert.equal((await service('observe-plan', { ...body, previousTaskId: first.taskId })).status, 409);
    assert.equal((await service('observe-plan', { ...body, instanceId: next.taskId })).status, 409);
    const foreignToken = f.jwt({ sub: 'foreign' });
    const foreign = (await f.call('/api/admin/state', { token: foreignToken })).json();
    assert.equal((await f.call('/api/admin/deployments/observe-plan', { token: foreignToken, headers: { 'x-csrf-token': foreign.csrf }, body })).status, 409);
    const previous = state.provider;
    state.resources = null;
    const calls = [];
    let live = versionId, binding = resource.remoteId, percent = 100, created = deployedAt;
    state.provider = (request, context) => {
      const match = /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/a{32}\/workers\/scripts\/test-worker\/(settings|deployments)$/.exec(request.url);
      if (!match) return previous(request, context);
      calls.push(request.method); assert.equal(request.headers.get('authorization'), 'Bearer ' + fakeToken);
      const result = match[1] === 'settings'
        ? { bindings: [{ name: 'DB', type: 'd1', id: binding }, { name: 'VALUE', type: 'plain_text', text: 'do-not-record' }] }
        : { deployments: [{ id: deploymentId, created_on: created, versions: [{ percentage: percent, version_id: live }] }] };
      return Response.json({ success: true, result });
    };
    for (const [field, mutate, restore] of [
      ['partial traffic', () => { percent = 99; }, () => { percent = 100; }],
      ['wrong database', () => { binding = versionId; }, () => { binding = resource.remoteId; }],
      ['outside update window', () => { created = new Date(job.submittedAt - 60_000).toISOString(); }, () => { created = deployedAt; }],
    ]) { mutate(); assert.equal((await service('observe-plan', body)).status, 409, field); restore(); }
    const preview = async () => {
      const response = await service('observe-plan', body); assert.equal(response.status, 200, response.text); return response.json();
    };
    const review = await preview(), competing = await preview();
    assert.equal(review.plan.requestedSourceSha, updatedSha);
    assert.equal(review.plan.requestedVersion, '2.0.0');
    assert.deepEqual(review.plan.components.map(row => row.versionId), [versionId]);
    assert.ok(!JSON.stringify(review).includes('do-not-record'));
    assert.equal((await service('observe-submit', { ...review, plan: { ...review.plan, requestedSourceSha: 'e'.repeat(40) } })).status, 409);
    live = deploymentId;
    assert.equal((await service('observe-submit', review)).status, 409);
    live = versionId;
    assert.equal((await service('service-state', query)).json().observation, null);
    const results = await Promise.all([service('observe-submit', review), service('observe-submit', review), service('observe-submit', competing)]);
    assert.ok([200, 409].includes(results[0].status) && results[0].status === results[1].status && results[0].status !== results[2].status);
    const accepted = results[0].status === 200 ? results[0].json() : results[2].json();
    assert.equal(accepted.status, 'runtime-observed'); assert.equal(accepted.preservation, 'unknown');
    await f.restart();
    const saved = (await service('service-state', { ...query, reconcile: false })).json();
    assert.deepEqual(saved.observation, accepted); assert.deepEqual(saved.job, original.job);
    assert.deepEqual((await service('state', { taskId: next.taskId })).json().job, original.job);
    assert.equal(saved.canUpdate, false); assert.equal(saved.canDelete, false); assert.equal(saved.canObserve, false);
    assert.equal((await service('plan', { ...update, instance: { ...update.instance, previousTaskId: next.taskId } })).status, 409);
    assert.equal(state.dispatches, 3); assert.ok(calls.length > 0 && calls.every(method => method === 'GET'));
  } finally { await f.close(); }
});
