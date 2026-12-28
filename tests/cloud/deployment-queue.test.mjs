import test from 'node:test';
import assert from 'node:assert/strict';
import { connectedFixture } from './connected-fixture.mjs';

async function fixture(t) {
  const suite = await connectedFixture(), { f, auth, api, preview } = suite;
  t.after(() => f.close());
  const account = 'a'.repeat(32), owner = auth.ownerId, blocker = 'dc-' + '7'.repeat(32);
  const get = async (name, id) => { const ns = await f.mf.getDurableObjectNamespace(name); return ns.get(ns.idFromName(id)); };
  const vault = () => get('CONNECTIONS', 'connections/v1/' + owner);
  const locks = () => get('DEPLOYMENT_LOCKS', 'deployment-account/v1/' + account);
  await (await locks()).claim(owner, blocker, account, 'other/repo/busy', [], 'b'.repeat(64));
  const { executionEnabled, ...ticket } = await preview();
  const queue = (patch = {}) => api('queue', { ...ticket, maxWaitSeconds: 900, ...patch });
  const list = async () => (await api('queue-list', {})).json().queue;
  const tick = async () => (await vault()).runPush();
  const release = async () => (await locks()).release(blocker);
  return { ...suite, vault, queue, list, tick, release, ticket, taskId: ticket.taskId };
}

test('explicit wait survives restart without a reservation, then dispatches once and never replays an unknown outcome', async t => {
  const { f, api, queue, list, tick, release, ticket, taskId, state, vault } = await fixture(t);
  for (const patch of [{ maxWaitSeconds: 901 }, { confirmation: 'a'.repeat(64) }, { plan: { ...ticket.plan, resources: {} } }])
    assert.equal((await queue(patch)).status, 409);
  const result = await queue(); assert.equal(result.status, 200, result.text);
  assert.equal(result.json().status, 'waiting'); assert.deepEqual((await queue()).json(), result.json());
  assert.deepEqual(await list(), [result.json()]);
  const raw = JSON.stringify(await (await vault()).queueSnapshot());
  for (const hidden of [ticket.confirmation, 'test-worker', 'test-database']) assert.ok(!raw.includes(hidden));
  await assert.rejects((await vault()).queueRows('f'.repeat(64)));
  await f.restart(); await tick(); assert.equal((await api('state', { taskId })).status, 409);
  state.dispatchLost = true; await release(); await tick(); await tick();
  assert.equal(state.dispatches, 1); assert.deepEqual(await list(), []);
  assert.equal((await api('state', { taskId })).json().job.status, 'dispatch-unknown');
  assert.equal((await api('queue-cancel', { taskId })).status, 409);
});

test('cancel and duplicate enqueue cannot resurrect a queued ticket or bypass it with immediate submit', async t => {
  const { queue, api, taskId, ticket, state, release, tick, list } = await fixture(t);
  assert.equal((await queue()).status, 200); await release();
  assert.equal((await api('submit', ticket)).status, 409);
  assert.equal((await api('queue-cancel', { taskId })).json().status, 'cancelled');
  assert.equal((await queue()).json().status, 'cancelled'); await tick();
  assert.equal((await api('submit', ticket)).status, 409); assert.equal(state.dispatches, 0); assert.deepEqual(await list(), []);
});

test('queue rechecks executor availability before reservation', async t => {
  const { queue, api, taskId, state, release, tick, list } = await fixture(t);
  assert.equal((await queue()).status, 200); state.executorDisabled = true;
  await release(); await tick(); assert.equal((await list())[0].status, 'review');
  assert.equal((await api('state', { taskId })).status, 409); assert.equal(state.dispatches, 0);
});

for (const status of ['expired', 'review']) test(`waiting intent stops before registration: ${status}`, async t => {
  const { f, queue, api, taskId, state, vault, release, tick, list } = await fixture(t);
  assert.equal((await queue()).status, 200);
  if (status === 'expired') await (await vault()).expireQueue();
  else { f.bindings.SBA_CONNECTED_EXECUTOR_SHA = '9'.repeat(40); await f.restart(); }
  await release(); await tick(); assert.equal((await list())[0].status, status);
  assert.equal((await api('state', { taskId })).status, 409); assert.equal(state.dispatches, 0);
  assert.equal((await (await vault()).queueSnapshot())[0].sealed, null);
});
