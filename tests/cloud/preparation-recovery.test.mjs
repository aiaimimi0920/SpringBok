import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connectedFixture } from './connected-fixture.mjs';
import { declaration } from './deployment-fixture.mjs';
import { previewFixture, blockedUpdate } from './preview-fixture.mjs';
import { updatedSha } from './service-fixture.mjs';
import { mockPreflight, preflightBindings } from './preflight-fixture.mjs';

const account = 'a'.repeat(32), task = () => 'dc-' + randomUUID().replaceAll('-', '');

test('supersede skips an unclaimed update, keeps its audit trail and fences late execution across restart', async () => {
  const f = await previewFixture();
  try {
    const { update, draft, state } = await blockedUpdate(f);
    const { instance, ...resume } = (await f.service('resume-plan', { taskId: update.taskId })).json();
    assert.equal(instance.application.version, '2.0.0');
    assert.equal((await state()).canSupersede, true);
    assert.equal((await f.service('plan', { ...draft, sourceSha: updatedSha })).status, 409);
    f.state.finalVersion = '3.0.0';
    assert.equal((await f.service('plan', { ...draft, instanceId: task() })).status, 409);
    assert.equal((await f.service('plan', { ...draft, values: {} })).status, 409);
    const response = await f.service('plan', draft);
    assert.equal(response.status, 200, response.text);
    const target = response.json(), stale = (await f.service('plan', draft)).json();
    assert.equal(target.plan.supersedes.taskId, update.taskId);
    assert.equal(target.plan.operation.previousTaskId, draft.instanceId);
    assert.equal(target.plan.operation.previous.applicationVersion, '1.0.0');
    const forged = structuredClone(target); forged.plan.supersedes.taskId = task();
    assert.equal((await f.submit(forged)).status, 409);
    assert.equal((await state()).canResume, true);
    const accepted = await f.submit(target);
    assert.equal(accepted.status, 200, accepted.text);
    assert.equal((await f.submit(stale)).status, 409);
    assert.equal((await f.submit(target)).status, 200);
    assert.equal(f.state.request.taskId, target.taskId);
    assert.equal(f.state.request.sourceSha, draft.sourceSha);
    assert.equal(f.state.dispatches, 2);
    assert.equal(f.state.created.length, 1);
    f.complete(await (await f.machine()).json());
    const result = await state();
    assert.equal(result.job.status, 'succeeded');
    assert.equal(result.instance.application.version, '3.0.0');
    assert.equal(result.history[1].supersededBy, target.taskId);
    assert.equal(result.history[0].supersedes, update.taskId);
    await f.f.restart();
    assert.equal((await f.submit(update)).json().status, 'superseded');
    assert.equal((await f.service('resume-submit', resume)).status, 409);
    assert.equal((await f.service('resume-plan', { taskId: update.taskId })).status, 409);
    const ns = await f.f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS');
    const locks = ns.get(ns.idFromName('deployment-account/v1/' + account));
    await assert.rejects(locks.claim(f.auth.ownerId, update.taskId, account, 'other/repo/late', [], update.plan.digest));
    await locks.claim(f.auth.ownerId, task(), account, 'other/repo/late', [], update.plan.digest);
    assert.equal(f.state.dispatches, 2);
  } finally { await f.f.close(); }
});

test('an account claim won after planning blocks supersession even without an initialized job', async () => {
  const f = await previewFixture();
  try {
    const { update, draft, state } = await blockedUpdate(f);
    f.state.finalVersion = '3.0.0';
    const target = (await f.service('plan', draft)).json();
    assert.ok(target.plan);
    const ns = await f.f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS');
    const locks = ns.get(ns.idFromName('deployment-account/v1/' + account));
    await locks.claim(f.auth.ownerId, update.taskId, account, 'other/repo/winner', [], update.plan.digest);
    await locks.release(update.taskId);
    assert.equal((await f.submit(target)).status, 409);
    assert.equal((await f.service('plan', draft)).status, 409);
    assert.equal((await state()).taskId, update.taskId);
    assert.equal(f.state.dispatches, 1);
  } finally { await f.f.close(); }
});

test('an interrupted replacement can resume the final reservation, never the skipped task', async () => {
  const f = await previewFixture();
  try {
    const { draft, update, state } = await blockedUpdate(f);
    f.state.finalVersion = '3.0.0';
    const target = (await f.service('plan', draft)).json();
    const vault = () => f.f.mf.getDurableObjectNamespace('CONNECTIONS').then(ns => ns.get(ns.idFromName('connections/v1/' + f.auth.ownerId)));
    const ns = await f.f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS');
    const locks = ns.get(ns.idFromName('deployment-account/v1/' + account)), blocker = task();
    await locks.claim(f.auth.ownerId, blocker, account, 'other/repo/reblock', [], 'd'.repeat(64));
    await assert.rejects((await vault()).reserveDeployment(f.auth.ownerId, target.taskId, target.plan));
    assert.equal((await state()).superseding, true);
    assert.equal((await state()).canResume, false);
    await locks.release(blocker);
    await f.f.restart();
    const retry = (await f.service('plan', draft)).json();
    await (await vault()).reserveDeployment(f.auth.ownerId, retry.taskId, retry.plan);
    await f.f.restart();
    assert.equal((await f.service('resume-plan', { taskId: update.taskId })).status, 409);
    const confirmation = await f.service('resume-plan', { taskId: retry.taskId });
    assert.equal(confirmation.status, 200, confirmation.text);
    const { instance, ...body } = confirmation.json();
    assert.equal(instance.application.version, '3.0.0');
    assert.equal((await f.service('resume-submit', body)).status, 200);
    assert.equal(f.state.request.taskId, retry.taskId);
    assert.equal(f.state.dispatches, 2);
  } finally { await f.f.close(); }
});

test('competing resume and supersede confirmations elect one dispatch; unknown is never supersedable', async () => {
  const f = await previewFixture();
  try {
    const { draft, update, state } = await blockedUpdate(f);
    const { instance, ...resume } = (await f.service('resume-plan', { taskId: update.taskId })).json();
    assert.equal(instance.application.version, '2.0.0');
    f.state.finalVersion = '3.0.0';
    const target = (await f.service('plan', draft)).json();
    const outcomes = await Promise.all([f.submit(target), f.service('resume-submit', resume)]);
    assert.deepEqual(outcomes.map(r => r.status).sort(), [200, 409]);
    const winner = f.state.request.taskId;
    assert.equal(winner, outcomes[0].status === 200 ? target.taskId : update.taskId);
    f.complete(await (await f.machine()).json(), 'unknown');
    assert.equal((await state()).job.status, 'unknown');
    assert.equal((await f.service('plan', { ...draft, previousTaskId: winner })).status, 409);
    assert.equal(f.state.dispatches, 2);
  } finally { await f.f.close(); }
});

async function fixture() {
  const value = await connectedFixture(), { state, input, f, auth } = value, provider = state.provider;
  state.resources = null; state.creates = 0;
  state.declaration = { ...structuredClone(declaration), schemaVersion: 2, accountMode: 'single',
    accounts: [{ key: 'runtime', label: '账户', path: ['accountId'], secret: 'CLOUDFLARE_API_TOKEN' }],
    fields: declaration.fields.map(row => ({ ...row, template: row.type === 'text' ? '{instance}-worker' : null })),
    resources: declaration.resources.map(row => ({ ...row, account: 'runtime', nativeAccount: 'runtime', nameTemplate: '{instance}-db' })),
    targets: declaration.targets.map(row => ({ ...row, account: 'runtime' })) };
  input.values = { vars: { issuer: 'https://accounts.example.com' } }; input.resources = {};
  state.provider = async (request, context) => {
    if (request.url.endsWith('/d1/database') && request.method === 'POST') {
      state.creates++; const body = await request.json();
      if (state.failCreate) return new Response(null, { status: 503 });
      return Response.json({ success: true, result: { name: body.name, uuid: '87654321-1234-1234-1234-123456789abc' } });
    }
    return provider(request, context);
  };
  const vault = () => f.mf.getDurableObjectNamespace('CONNECTIONS').then(ns => ns.get(ns.idFromName('connections/v1/' + auth.ownerId)));
  const locks = () => f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS').then(ns => ns.get(ns.idFromName('deployment-account/v1/' + account)));
  const claim = async (id, keys = []) => (await locks()).claim(auth.ownerId, id, account, 'other/repo/' + id, keys, 'd'.repeat(64));
  const reserve = async () => {
    const blocker = task(); await (await locks()).competeAfterInspection(auth.ownerId, blocker, account, 'other/repo/' + blocker, [], 'd'.repeat(64));
    const plan = await value.preview(); assert.equal((await value.submit(plan)).status, 409);
    await (await locks()).release(blocker); return plan;
  };
  const confirmation = async id => { const result = await value.api('resume-plan', { taskId: id }); assert.equal(result.status, 200, result.text); const { instance, ...body } = result.json(); return body; };
  return { ...value, vault, locks, claim, reserve, confirmation };
}

test('declared ownership permits shared external issuer but refuses a claimed worker', async () => {
  const x = await fixture();
  try {
    const prior = task(); await x.claim(prior, ['identity:https://accounts.example.com']); await (await x.locks()).release(prior);
    const plan = await x.preview(); assert.equal((await x.submit(plan)).status, 200); assert.equal(x.state.creates, 1);
  } finally { await x.f.close(); }
  const y = await fixture();
  try {
    const prior = task(); await y.claim(prior, ['identity:testing-worker']); await (await y.locks()).release(prior);
    assert.equal((await y.submit(await y.preview())).status, 409); assert.equal(y.state.creates, 0); assert.equal(y.state.dispatches, 0);
  } finally { await y.f.close(); }
});

test('reserved recovery is owner/CSRF/digest/expiry bound and consumes once across concurrent requests and restart', async () => {
  const x = await fixture();
  try {
    const plan = await x.reserve(); await x.f.restart();
    const state = await x.api('service-state', { instanceId: plan.taskId, reconcile: true }); assert.equal(state.json().canResume, true);
    assert.equal((await x.f.call('/api/admin/deployments/resume-plan', { token: x.session.token, body: { taskId: plan.taskId } })).status, 403);
    const foreign = x.f.jwt({ sub: 'foreign' }), auth = (await x.f.call('/api/admin/state', { token: foreign })).json();
    assert.equal((await x.f.call('/api/admin/deployments/resume-plan', { token: foreign, headers: { 'x-csrf-token': auth.csrf }, body: { taskId: plan.taskId } })).status, 409);
    const body = await x.confirmation(plan.taskId);
    for (const patch of [{ digest: 'f'.repeat(64) }, { expiresAt: 1 }, { expiresAt: Date.now() + 500000 }, { confirmation: 'forged' }, { plan: {} }]) assert.equal((await x.api('resume-submit', { ...body, ...patch })).status, 409);
    assert.equal(x.state.creates, 0);
    const results = await Promise.all([x.api('resume-submit', body), x.api('resume-submit', body)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]); assert.equal(x.state.creates, 1); assert.equal(x.state.dispatches, 1);
    assert.equal(x.state.request.taskId, plan.taskId); assert.equal(x.state.request.sourceSha, plan.plan.application.sourceSha);
    await x.f.restart(); assert.equal((await x.api('resume-submit', body)).status, 409);
    assert.equal((await x.submit(plan)).status, 200); assert.equal(x.state.creates, 1); assert.equal(x.state.dispatches, 1);
    const row = (await (await x.vault()).deploymentIndex(x.auth.ownerId)).find(row => row.taskId === plan.taskId);
    assert.deepEqual(row.preparation.intent, plan.plan); assert.equal(row.preparation.phase, 'ready'); assert.ok(row.preparation.recovery.id);
  } finally { await x.f.close(); }
});

test('recovery fence denies the original in-flight provision and a second recovery after restart', async () => {
  const x = await fixture();
  try {
    const plan = await x.reserve(), id = randomUUID();
    await (await x.vault()).beginPreparationRecovery(x.auth.ownerId, plan.taskId, plan.plan.digest, id);
    await assert.rejects((await x.vault()).provisionDeployment(x.auth.ownerId, plan.taskId, plan.plan));
    await assert.rejects((await x.vault()).provisionDeployment(x.auth.ownerId, plan.taskId, plan.plan, randomUUID()));
    await x.f.restart(); assert.equal((await x.api('resume-plan', { taskId: plan.taskId })).status, 409);
    await (await x.vault()).provisionDeployment(x.auth.ownerId, plan.taskId, plan.plan, id);
    await assert.rejects((await x.vault()).provisionDeployment(x.auth.ownerId, plan.taskId, plan.plan, id)); assert.equal(x.state.creates, 1);
  } finally { await x.f.close(); }
});

test('provider creation failure remains unknown and cannot be resumed', async () => {
  const x = await fixture();
  try {
    const plan = await x.reserve(), body = await x.confirmation(plan.taskId); x.state.failCreate = true;
    assert.equal((await x.api('resume-submit', body)).status, 409); assert.equal(x.state.creates, 1);
    await x.f.restart(); assert.equal((await x.api('resume-plan', { taskId: plan.taskId })).status, 409);
    const state = (await x.api('service-state', { instanceId: plan.taskId, reconcile: true })).json();
    assert.equal(state.preparation.phase, 'unknown'); assert.equal(state.canResume, false); assert.equal(x.state.dispatches, 0);
  } finally { await x.f.close(); }
});

test('released claim cannot be revived by an identical task', async () => {
  const x = await fixture();
  try {
    const id = task(); await x.claim(id); await x.claim(id); await (await x.locks()).release(id);
    await assert.rejects(x.claim(id)); await x.claim(task()); await assert.rejects(x.claim(id));
  } finally { await x.f.close(); }
});

test('creating, ready, unknown, nonempty resources and existing bootstrap never qualify for recovery', async () => {
  const x = await fixture();
  try {
    const plan = await x.reserve();
    for (const patch of [{ phase: 'creating' }, { phase: 'unknown' }, { phase: 'ready' }, { phase: 'reserved', resources: { database: { status: 'creating' } } }]) {
      await (await x.vault()).patchPreparation(plan.taskId, patch);
      assert.equal((await x.api('resume-plan', { taskId: plan.taskId })).status, 409);
    }
    await (await x.vault()).patchPreparation(plan.taskId, { phase: 'reserved', resources: {} });
    const ns = await x.f.mf.getDurableObjectNamespace('CONNECTED_TASKS');
    await ns.get(ns.idFromName('connected/v1/' + plan.taskId)).initialize(x.auth.ownerId, plan.taskId, plan.plan);
    assert.equal((await x.api('resume-plan', { taskId: plan.taskId })).status, 409);
    assert.equal(x.state.creates, 0); assert.equal(x.state.dispatches, 0);
  } finally { await x.f.close(); }
});

test('stale connection and retained account lane reject recovery before resource creation', async () => {
  const x = await fixture();
  try {
    const plan = await x.reserve(), body = await x.confirmation(plan.taskId);
    await x.f.call('/api/admin/connections', { ...x.session, body: { action: 'disable', id: x.input.cloudflare.id, revision: 1 } });
    assert.equal((await x.api('resume-submit', body)).status, 409); assert.equal(x.state.creates, 0);
  } finally { await x.f.close(); }
  const y = await fixture();
  try {
    const plan = await y.reserve(), body = await y.confirmation(plan.taskId), blocker = task(); await y.claim(blocker);
    const conflict = await y.api('resume-submit', body);
    assert.equal(conflict.status, 409); assert.equal(y.state.creates, 0);
    assert.deepEqual(conflict.json(), { error: 'account-lane-busy', reservation: 'recorded', taskId: plan.taskId, blockingTaskIds: [blocker] });
    assert.equal((await y.api('resume-plan', { taskId: plan.taskId })).status, 409);
    await (await y.locks()).release(blocker);
    assert.equal((await y.api('resume-plan', { taskId: plan.taskId })).status, 200);
  } finally { await y.f.close(); }
});

test('known busy lane leaves the old head intact; a post-check race records the update and resumes once', async () => {
  const f = await previewFixture(preflightBindings);
  const proof = mockPreflight(f.state);
  try {
    const first = (await f.service('plan', f.input)).json();
    assert.equal((await f.submit(first)).status, 200);
    f.complete(await (await f.machine()).json());
    assert.equal((await f.service('service-state', { instanceId: first.taskId, reconcile: true })).json().canUpdate, true);
    assert.equal(f.state.created.length, 1);

    const ns = await f.f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS');
    const locks = ns.get(ns.idFromName('deployment-account/v1/' + account));
    const blocker = task();
    await locks.claim(f.auth.ownerId, blocker, account, 'other/repo/concurrent', [], 'd'.repeat(64));

    const update = (await f.service('plan', { ...f.input, sourceSha: updatedSha, instance: { id: first.taskId, previousTaskId: first.taskId } })).json();
    const blocked = await f.submit(update);
    assert.equal(blocked.status, 409);
    assert.deepEqual(blocked.json(), { error: 'account-lane-busy', reservation: 'not-attempted', taskId: update.taskId, blockingTaskIds: [blocker] });
    const untouched = (await f.service('service-state', { instanceId: first.taskId, reconcile: false })).json();
    assert.equal(untouched.taskId, first.taskId); assert.equal(untouched.canUpdate, true);
    assert.equal((await f.service('state', { taskId: update.taskId })).status, 409);
    await locks.release(blocker);

    const winner = task();
    await locks.competeAfterInspection(f.auth.ownerId, winner, account, 'other/repo/winner', [], 'd'.repeat(64));
    const raced = await f.submit(update);
    assert.equal(raced.status, 409);
    assert.deepEqual(raced.json(), { error: 'account-lane-busy', reservation: 'recorded', taskId: update.taskId, blockingTaskIds: [] });
    assert.equal((await f.submit(update)).json().status, 'preparation-unconfirmed');
    assert.equal(f.state.dispatches, 1);

    const unconfirmed = (await f.service('service-state', { instanceId: first.taskId, reconcile: true })).json();
    assert.equal(unconfirmed.status, 'preparation-unconfirmed');
    assert.equal(unconfirmed.canUpdate, false);
    assert.equal(unconfirmed.canResume, true);
    assert.deepEqual(unconfirmed.lane, { status: 'not-held', taskIds: [] }, 'another instance holds the account');

    // While the concurrent service still holds the account lane, resume-plan rejects with account-lane-busy without consuming recovery.
    const busyPlan = await f.service('resume-plan', { taskId: update.taskId });
    assert.equal(busyPlan.status, 409);
    assert.deepEqual(busyPlan.json(), { error: 'account-lane-busy', reservation: 'recorded', taskId: update.taskId, blockingTaskIds: [winner] });
    assert.equal((await f.service('service-state', { instanceId: first.taskId, reconcile: true })).json().canResume, true);

    await locks.release(winner);
    await f.f.restart();
    assert.equal(update.plan.application.preflight.runId, proof.id);
    proof.id++; // A later successful run must not replace the original reservation's proof.
    const confirmation = await f.service('resume-plan', { taskId: update.taskId });
    assert.equal(confirmation.status, 200, confirmation.text);
    const { instance, ...body } = confirmation.json();
    assert.equal(instance.id, first.taskId);
    assert.equal(instance.action, 'update');
    assert.equal(instance.application.sourceSha, updatedSha);

    const outcomes = await Promise.all([f.service('resume-submit', body), f.service('resume-submit', body)]);
    assert.deepEqual(outcomes.map(r => r.status).sort(), [200, 409]);
    assert.equal(f.state.created.length, 1);
    assert.equal(f.state.dispatches, 2);
    assert.equal(f.state.request.taskId, update.taskId);
    assert.equal(f.state.request.action, 'update');
    assert.equal(f.state.request.sourceSha, updatedSha);
    assert.equal((await f.service('resume-plan', { taskId: update.taskId })).status, 409);

    f.complete(await (await f.machine()).json());
    const finalState = (await f.service('service-state', { instanceId: first.taskId, reconcile: true })).json();
    assert.equal(finalState.job.status, 'succeeded');
    assert.equal(finalState.instance.application.version, '2.0.0');
    assert.equal(finalState.canUpdate, true);
  } finally { await f.f.close(); }
});
