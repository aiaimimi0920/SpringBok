import test from 'node:test';
import assert from 'node:assert/strict';
import { serviceFixture, updatedSha } from './service-fixture.mjs';
import { configurePreviewFixture } from './preview-fixture.mjs';

async function fixture(staticSite = false) {
  const x = await serviceFixture(), { service, input, github, submit, receipt, machine, state } = x;
  if (staticSite) {
    configurePreviewFixture(x);
    state.declaration.resources = [];
    state.finalVersion = '2.0.1';
  }
  const first = (await service('plan', { ...input, github, repository: 'owner/repo' })).json();
  await submit(first); receipt(await (await machine()).json());
  await service('service-state', { instanceId: first.taskId, reconcile: true });
  const next = (await service('plan', { ...input, github, repository: 'owner/repo', sourceSha: updatedSha,
    instance: { id: first.taskId, previousTaskId: first.taskId } })).json();
  await submit(next);
  const original = state.provider;
  state.failRun = true;
  state.provider = async (request, context) => {
    const url = request.url;
    if (/\/actions\/runs\/\d+$/.test(url) && !url.endsWith('/456')) {
      const response = await original(new Request(url.replace(/\/\d+$/, '/456'), request), context);
      const value = await response.json(); return Response.json({ ...value, id: Number(url.split('/').at(-1)), status: state.failRun?'completed':'in_progress', conclusion: state.failRun?'failure':null });
    }
    const response = await original(request, context);
    if (url.endsWith('/actions/runs/456') && state.failRun) return Response.json({ ...await response.json(), status: 'completed', conclusion: 'failure' });
    if (url.endsWith('/dispatches') && !state.useFixtureReceipt) {const id=state.nextRunId=(state.nextRunId??788)+1;return Response.json({ ...await response.json(), workflow_run_id: id,
      run_url: 'https://api.github.com/repos/owner/executor/actions/runs/'+id, html_url: 'https://github.com/owner/executor/actions/runs/'+id });}
    return response;
  };
  return { ...x, first, next };
}

const replacement = x => ({ action: 'supersede', instanceId: x.first.taskId, previousTaskId: x.next.taskId,
  runId: 456, sourceSha: '9'.repeat(40) });

test('failed no-permit update can be replaced once from the successful baseline, fencing even an approved restart', async t => {
  const x = await fixture(true); t.after(() => x.f.close());
  const { service, state, next, submit, first } = x, draft = replacement(x);
  const old = { taskId: next.taskId };
  assert.equal((await service('reconcile', old)).json().job.errorCode, 'SBA_RUN_UNCONFIRMED');
  const { instance, ...restart } = (await service('restart-plan', old)).json();
  const response = await service('plan', draft);
  assert.equal(response.status, 200, response.text);
  const plan = response.json();
  assert.equal(plan.plan.operation.previousTaskId, first.taskId);
  assert.equal(plan.plan.supersedes.run.runId, 456);
  assert.equal(plan.plan.supersedes.run.requestDigest, restart.digest);
  assert.deepEqual(plan.plan.configuration, first.plan.configuration);
  const stale = (await service('plan', draft)).json();
  const forged = structuredClone(plan); forged.plan.supersedes.run.runId++;
  assert.equal((await submit(forged)).status, 409);
  state.failRun = false;
  assert.equal((await submit(plan)).status, 409);
  state.failRun = true;
  state.useFixtureReceipt = true; // Receipt fixture uses run 456, bound to the new task and digest.
  const accepted = await submit(plan);
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal((await submit(stale)).status, 409);
  assert.equal((await submit(plan)).status, 200);
  assert.equal(state.dispatches, 3);
  assert.equal(state.request.sourceSha, draft.sourceSha);
  await x.f.restart();
  assert.equal((await service('restart-submit', restart)).status, 409);
  const archived = (await service('state', old)).json();
  assert.equal(archived.supersededBy, plan.taskId);
  assert.equal(archived.attempts[0].proof.requestDigest, restart.digest);
  const ns = await x.f.mf.getDurableObjectNamespace('CONNECTED_TASKS');
  const stub = ns.get(ns.idFromName('connected/v1/' + next.taskId));
  await assert.rejects(stub.permit(next.taskId, restart.digest, 456));
  state.failRun = false;
  const permit = await x.machine();
  assert.equal(permit.status, 200);
  x.receipt(await permit.json(), 'succeeded', { checks: ['backup-created','data-preserved'].map(id => ({id,passed:true})) });
  const result = (await service('service-state', {instanceId:first.taskId,reconcile:true})).json();
  assert.equal(result.job.status, 'succeeded');
  assert.equal(result.history[1].supersededBy, plan.taskId);
  assert.equal(result.lane.status, 'not-held');
});

test('replacement refuses a job after permit delivery even if the provider reports failure', async t => {
  const x = await fixture(true); t.after(() => x.f.close());
  x.state.failRun = false;
  x.state.runStatus = 'in_progress';
  assert.equal((await x.machine()).status, 200);
  x.state.failRun = true;
  assert.equal((await x.service('plan', replacement(x))).status, 409);
  assert.equal(x.state.dispatches, 2);
});

test('interrupted fencing can be resumed with the same failed run but cannot restart it', async t => {
  const x = await fixture(true); t.after(() => x.f.close());
  const old = { taskId: x.next.taskId }, draft = replacement(x);
  await x.service('reconcile', old);
  const plan = (await x.service('plan', draft)).json();
  const owner = (await x.f.call('/api/admin/state', x.session)).json().ownerId;
  const ns = await x.f.mf.getDurableObjectNamespace('CONNECTED_TASKS');
  const stub = ns.get(ns.idFromName('connected/v1/' + old.taskId));
  await stub.fenceUnstartedUpdate(owner, { ...plan.plan.supersedes.run, verifiedAt: Date.now() });
  await x.f.restart();
  assert.equal((await x.service('restart-plan', old)).status, 409);
  const resumed = await x.service('plan', draft);
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal((await x.submit(resumed.json())).status, 200);
  assert.equal(x.state.dispatches, 3);
});

test('replacement refuses a missing, wrong or still live run, older version and a competing restart', async t => {
  const x = await fixture(true); t.after(() => x.f.close());
  const draft = replacement(x), old = {taskId:x.next.taskId};
  assert.equal((await x.service('plan', draft)).status, 409);
  await x.service('reconcile', old);
  for (const patch of [{runId:undefined}, {runId:900}, {sourceSha:updatedSha}])
    assert.equal((await x.service('plan', {...draft,...patch})).status, 409);
  const target = (await x.service('plan', draft)).json();
  const { instance, ...restart } = (await x.service('restart-plan', old)).json();
  assert.equal((await x.service('restart-submit', restart)).status, 200);
  assert.equal((await x.submit(target)).status, 409);
  assert.equal(x.state.dispatches, 3);
});

test('unstarted update restart preserves the exact request and old proof, dispatches once and rejects old run', async () => {
  const { f, next, api, state, token, machine, session } = await fixture();
  try {
    const request = structuredClone(state.request), plan = await api('restart-plan', { taskId: next.taskId });
    assert.equal(plan.status, 200, plan.text);
    const { instance, ...body } = plan.json();
    const results = await Promise.all([api('restart-submit', body), api('restart-submit', body)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]); assert.equal(state.dispatches, 3);
    assert.deepEqual(state.request, request);
    const current = (await api('state', { taskId: next.taskId })).json().job;
    assert.equal(current.runId, 789); assert.equal(current.permitAt, null); assert.equal(current.result, null);
    assert.equal((await machine()).status, 403);
    await f.restart();
    const history=(await api('state',{taskId:next.taskId})).json().attempts;
    assert.equal(history.length,1);assert.equal(history[0].job.runId,456);assert.equal(history[0].job.permitAt,null);
    assert.equal(history[0].outcome,'not-executed');assert.equal(history[0].proof.conclusion,'failure');
    const locks=await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS');
    const owner=(await f.call('/api/admin/state',session)).json().ownerId;
    await assert.rejects(locks.get(locks.idFromName('deployment-account/v1/'+'a'.repeat(32))).claim(owner,'dc-'+'f'.repeat(32),'a'.repeat(32),'other/repo/testing',[],'d'.repeat(64)),'recovery must retain the original account lane');
    state.failRun=false;
    const permit = await machine('permit', { headers: { authorization: `Bearer ${token({ run_id: '789' })}`, 'content-type': 'application/json' } });
    assert.equal(permit.status, 200);
    assert.equal((await api('restart-submit', body)).status, 409);
    assert.equal((await api('restart-plan', { taskId: next.taskId })).status, 409);
    assert.equal((await f.call('/api/admin/deployments/restart-plan', { ...session, headers: {}, body: { taskId: next.taskId } })).status, 403);
  } finally { await f.close(); }
});

test('three recovery attempts are retained and a fourth cannot dispatch',async()=>{
  const {f,next,api,state}=await fixture();
  try{
    for(let n=0;n<3;n++){
      const plan=await api('restart-plan',{taskId:next.taskId});assert.equal(plan.status,200,plan.text);
      const {instance,...body}=plan.json();assert.equal((await api('restart-submit',body)).status,200);
    }
    await f.restart();assert.equal((await api('state',{taskId:next.taskId})).json().attempts.length,3);
    assert.equal((await api('restart-plan',{taskId:next.taskId})).status,409);assert.equal(state.dispatches,5);
  }finally{await f.close();}
});

test('restart requires owner CSRF, exact terminal failure and current confirmation', async () => {
  const { f, next, first, api, state, session } = await fixture();
  try {
    assert.equal((await api('restart-plan', { taskId: first.taskId })).status, 409);
    state.failRun = false; state.runStatus = 'in_progress';
    assert.equal((await api('restart-plan', { taskId: next.taskId })).status, 409);
    state.failRun = true;
    const { instance, ...body } = (await api('restart-plan', { taskId: next.taskId })).json();
    for (const patch of [{ digest: '0'.repeat(64) }, { runId: 999 }, { expiresAt: 1 }, { confirmation: 'forged' }])
      assert.equal((await api('restart-submit', { ...body, ...patch })).status, 409);
    const token = f.jwt({ sub: 'other-owner' }), other = (await f.call('/api/admin/state', { token })).json();
    assert.equal((await f.call('/api/admin/deployments/restart-plan', { token, headers: { 'x-csrf-token': other.csrf }, body: { taskId: next.taskId } })).status, 409);
    assert.equal((await f.call('/api/admin/deployments/restart-submit', { ...session, headers: {}, body })).status, 403);
    assert.equal(state.dispatches, 2);
  } finally { await f.close(); }
});

test('lost new dispatch cannot be replayed and disabling execution rejects confirmation', async () => {
  const {f,next,api,state,machine}=await fixture();
  try {
    const {instance,...body}=(await api('restart-plan',{taskId:next.taskId})).json();
    f.bindings.ENABLE_CONNECTED_DEPLOYMENTS='no';await f.restart();
    assert.equal((await api('restart-submit',body)).status,409);assert.equal(state.dispatches,2);
    f.bindings.ENABLE_CONNECTED_DEPLOYMENTS='yes';await f.restart();state.dispatchLost=true;
    const response=await api('restart-submit',body);assert.equal(response.status,200,response.text);
    assert.equal(response.json().job.status,'dispatch-unknown');assert.equal(response.json().job.runId,null);
    assert.equal((await api('restart-submit',body)).status,409);
    assert.equal((await api('restart-plan',{taskId:next.taskId})).status,409);
    assert.equal((await machine()).status,403);assert.equal(state.dispatches,3);
    const ns=await f.mf.getDurableObjectNamespace('CONNECTED_TASKS'),stub=ns.get(ns.idFromName('connected/v1/'+next.taskId));
    await assert.rejects(stub.permit(next.taskId,body.digest,456),'old in-flight permit is fenced even while new run ID is unknown');
    const prior=state.provider, archived=await (await prior(new Request('https://api.github.com/repos/owner/executor/actions/runs/456',{headers:{authorization:'Bearer synthetic-executor'}}))).json();
    let visible=[archived];
    state.provider=(request,context)=>request.url.includes('/runs?event=workflow_dispatch')?Response.json({workflow_runs:visible}):prior(request,context);
    assert.equal((await api('reconcile',{taskId:next.taskId})).json().job.runId,null,'an archived run is not the replacement');
    visible=[archived,{...archived,id:789}];
    state.failRun=false;
    assert.equal((await api('reconcile',{taskId:next.taskId})).json().job.runId,789,'archived run does not make a replacement ambiguous');
    await f.restart();assert.equal((await api('state',{taskId:next.taskId})).json().attempts.length,1);
  } finally {await f.close();}
});

test('failed unstarted state writes are observable by both reconcile and alarm without a second dispatch', async t => {
  const { f, preview, submit, api, state } = await serviceFixture({ TEST_FAIL_UNKNOWN: 'yes' });
  t.after(() => f.close());
  const plan = await preview(), taskId = plan.taskId;
  await submit(plan);
  const prior = state.provider;
  state.provider = async (request, context) => {
    const response = await prior(request, context);
    return request.url.endsWith('/actions/runs/456') ? Response.json({ ...await response.json(), status: 'completed', conclusion: 'timed_out' }) : response;
  };
  assert.equal((await api('reconcile', { taskId })).status, 409);
  const ns = await f.mf.getDurableObjectNamespace('CONNECTED_TASKS');
  assert.equal(await ns.get(ns.idFromName('connected/v1/' + taskId)).runAlarmCapturingFailure(), 'synthetic unknown write failure');
  assert.equal((await api('state', { taskId })).json().job.status, 'dispatched');
  assert.equal(state.dispatches, 1);
});

test('unstarted initial deploy and lost-dispatch run discovery can recover before permit consumption without replaying executed tasks', async () => {
  const x = await serviceFixture({ TEST_DENY_FULL_TASK_INDEX: 'yes' }), { f, service, input, github, submit, api, state, token, machine } = x;
  try {
    state.dispatchLost = true;
    const first = (await service('plan', { ...input, github, repository: 'owner/repo' })).json();
    const submitted = await submit(first); assert.equal(submitted.json().job.status, 'dispatch-unknown');
    const prior = state.provider;
    let runConclusion = 'cancelled', nextId = 800;
    state.provider = async (request, context) => {
      if (request.url.includes('/runs?event=workflow_dispatch')) {
        return Response.json({ workflow_runs: [{ id: 456, workflow_id: state.executorWorkflowId, event: 'workflow_dispatch',
          head_sha: state.executorSha, head_branch: `sba-executor-${state.executorSha}`, path: state.executorWorkflowPath, run_attempt: 1,
          repository: { id: 123, full_name: 'owner/executor' }, head_repository: { id: 123, full_name: 'owner/executor' },
          display_title: `sba:${state.request.taskId}:${state.digest}`, pull_requests: [], status: 'completed', conclusion: runConclusion }] });
      }
      if (/\/actions\/runs\/\d+$/.test(request.url)) {
        const id = Number(request.url.split('/').at(-1));
        const base = await (await prior(new Request(request.url.replace(/\/\d+$/, '/456'), request), context)).json();
        return Response.json({ ...base, id, status: id === 456 ? 'completed' : 'in_progress', conclusion: id === 456 ? runConclusion : null });
      }
      if (request.url.endsWith('/dispatches')) {
        const id = ++nextId;
        return Response.json({ workflow_run_id: id, run_url: `https://api.github.com/repos/owner/executor/actions/runs/${id}`, html_url: `https://github.com/owner/executor/actions/runs/${id}` });
      }
      return prior(request, context);
    };
    const ns=await f.mf.getDurableObjectNamespace('CONNECTED_TASKS'),stub=ns.get(ns.idFromName('connected/v1/'+first.taskId));
    await stub.expirePermit();
    const reconciled = (await service('service-state', { instanceId: first.taskId, reconcile: true })).json();
    assert.equal(reconciled.job.runId, 456); assert.equal(reconciled.job.status, 'unknown'); assert.equal(reconciled.canRestart, true);
    state.dispatchLost = false;
    const plan = await api('restart-plan', { taskId: first.taskId }); assert.equal(plan.status, 200, plan.text);
    const { instance: _, ...body } = plan.json();
    const restarted = await api('restart-submit', body); assert.equal(restarted.status, 200, restarted.text);
    assert.equal(restarted.json().job.runId, 801);
    const permit = await machine('permit', { headers: { authorization: `Bearer ${token({ run_id: '801' })}`, 'content-type': 'application/json' } });
    assert.equal(permit.status, 200);
    assert.equal((await api('restart-plan', { taskId: first.taskId })).status, 409, 'consumed permit can never restart');
  } finally { await f.close(); }
});
