import test from 'node:test';
import './ssh-cases.mjs';
import './ssh-deployment-cases.mjs';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { adminFixture } from './admin-fixture.mjs';
import { heartbeatFlags, heartbeatNode } from './heartbeat-fixture.mjs';

const flags = { ...heartbeatFlags, ENABLE_VPS_DEPLOYMENTS: 'yes', ENABLE_NODE_CHANNEL: 'no' };
const image = `sha256:${'1'.repeat(64)}`, previous = `sha256:${'2'.repeat(64)}`;
const target = { project: 'server', service: 'api', repository: 'ghcr.io/example/app', specDigest: image, digests: [previous, image] };
const poll = { protocolVersion: 2, target };
const route = node => `/api/admin/nodes/${node.context.nodeId}/vps`;
const request = revision => ({ revision, requestId: randomUUID(), target, action: 'update', image, previous });
async function admin(f, node, op = '', body, status = 200, extra = {}) {
  const response = await f.call(route(node) + op, { token: node.token, headers: node.headers, body, ...extra });
  assert.equal(response.status, status, response.text); return response.json();
}
async function machine(f, c, body = poll, status = 200, headers = {}) {
  const path = `/node/v2/vps/execute/${c.ownerId}/${c.nodeId}/${c.enrollmentId}/${body.target ? 'poll' : body.protocolVersion ? 'report' : 'resolution'}`;
  const response = await f.call(path, { token: null, body, headers: { authorization: `Bearer ${c.token}`, ...headers } });
  assert.equal(response.status, status, response.text); return response.json().result;
}
test('VPS is independently gated, requires active enrolled owner and execute, rejects unsafe input and stale authorization', async t => {
  const off = await adminFixture(heartbeatFlags); t.after(() => off.close());
  const disabled = await heartbeatNode(off);
  await admin(off, disabled, '', undefined, 503); await machine(off, disabled.roles.execute, poll, 503);
  const f = await adminFixture(flags); t.after(() => f.close());
  const pending = await heartbeatNode(f, {}, false); await admin(f, pending, '', undefined, 409);
  const node = await heartbeatNode(f), c = node.roles.execute;
  await admin(f, node, '', undefined, 403, { token: null });
  await admin(f, node, '', undefined, 409, { token: f.jwt({ sub: 'other-owner' }) });
  await machine(f, node.roles.observe, poll, 409);
  await machine(f, { ...c, enrollmentId: randomUUID() }, poll, 409);
  await machine(f, c, poll, 403, { cookie: 'invalid=1' });
  for (const patch of [{ command: 'no' }, { service: '--other' }, { repository: 'example.invalid/x:latest' }, { digests: ['latest'] }]) {
    await machine(f, c, { ...poll, target: { ...target, ...patch } }, 409);
  }
  assert.equal((await admin(f, node)).result.revision, 0);
  assert.equal((await machine(f, c)).status, 'idle');
  const input = request(1);
  await admin(f, node, '/preview', input, 403, { headers: {} });
  for (const patch of [{ previous: null }, { action: 'deploy' }, { image: previous }, { revision: 0 }, { extra: true }]) {
    await admin(f, node, '/preview', { ...input, ...patch }, 409);
  }
  const p = await admin(f, node, '/preview', input);
  await admin(f, node, '/submit', { ...p, expiresAt: 1 }, 409);
  await admin(f, node, '/submit', { ...p, input: { ...p.input, request: { ...input, image: previous, previous: image } } }, 409);
  await machine(f, c, { ...poll, target: { ...target, specDigest: previous } });
  await admin(f, node, '/submit', p, 409);
  assert.equal((await admin(f, node)).result.jobs.length, 0);
});

test('VPS abort requires an authorized, exact authenticated node response; lost replies are idempotent', async t => {
  const f = await adminFixture(flags); t.after(() => f.close());
  const node = await heartbeatNode(f), c = node.roles.execute;
  await machine(f, c);
  const p = await admin(f, node, '/preview', request(1)); await admin(f, node, '/submit', p);
  const { input } = await machine(f, c);
  const ref = { requestId: input.request.requestId, planDigest: input.planDigest };
  const report = { ...ref, protocolVersion: 2, outcome: 'unknown', image: null, code: 'COMPOSE_EXIT' };
  await machine(f, c, { ...report, code: 'sensitive stderr' }, 409);
  await machine(f, c, report);
  const inspect = { ...ref, revision: null };
  assert.equal((await machine(f, c, inspect)).status, 'unknown');
  const body = { requestId: ref.requestId, revision: (await admin(f, node)).result.revision };
  await admin(f, node, '/authorize-abort', body, 403, { headers: {} });
  await admin(f, node, '/authorize-abort', body); await admin(f, node, '/authorize-abort', body, 409);
  await f.restart();
  const { revision, status } = await machine(f, c, inspect);
  assert.equal(status, 'inspect'); assert.equal((await machine(f, c)).status, 'unknown');
  await machine(f, node.roles.observe, { ...ref, revision }, 409);
  await machine(f, c, { ...ref, revision: revision - 1 }, 409);
  await machine(f, c, { ...ref, revision, planDigest: image }, 409);
  assert.equal((await machine(f, c, { ...ref, revision })).status, 'aborted');
  assert.equal((await machine(f, c, inspect)).status, 'aborted');
  const last = (await admin(f, node)).result.jobs.at(-1);
  assert.deepEqual(last.receipt, report); assert.ok(last.resolution.resolvedAt);
  assert.equal((await machine(f, c)).status, 'idle');
});

test('VPS rolls over 100 jobs but retains archived IDs, receipts and replay fences across restarts', async t => {
  const f = await adminFixture(flags); t.after(() => f.close());
  const node = await heartbeatNode(f), c = node.roles.execute;
  const ns = await f.mf.getDurableObjectNamespace('NODES');
  const { nodeMailboxName } = await import('../../cloud/node-protocol.mjs');
  const stub = ns.get(ns.idFromName(nodeMailboxName(node.context)));
  await machine(f, c);
  const p = await admin(f, node, '/preview', request(1)); await admin(f, node, '/submit', p);
  await machine(f, c);
  const first = { protocolVersion: 2, requestId: p.input.request.requestId, planDigest: p.input.planDigest, outcome: 'healthy', image };
  await machine(f, c, first);
  let revision = (await admin(f, node)).result.revision;
  for (let i = 1; i <= 100; i++) {
    const input = { ...p.input, request: request(revision++) };
    await stub.adminVps(node.context, 'submit', input);
    await stub.adminVps(node.context, 'cancel', { requestId: input.request.requestId, revision: revision++ });
  }
  await f.restart();
  const state = (await admin(f, node)).result;
  assert.equal(state.jobs.length, 51); assert.equal(state.revision, revision);
  assert.equal((await machine(f, c, first)).status, 'healthy');
  await machine(f, c, { ...first, outcome: 'unknown', image: null }, 409);
  await admin(f, node, '/preview', { ...request(revision), requestId: first.requestId }, 409);
  assert.equal((await machine(f, c)).status, 'idle');
});

test('VPS confirmed queue, one claim, exact idempotent receipt, cancel before claim and durable unknown fence', async t => {
  const f = await adminFixture(flags); t.after(() => f.close());
  const node = await heartbeatNode(f), c = node.roles.execute;
  async function submit() {
    const { revision } = (await admin(f, node)).result;
    const p = await admin(f, node, '/preview', request(revision));
    for (let i = 0; i < 2; i++) assert.equal((await admin(f, node, '/submit', p)).result.status, 'queued');
    return p.input;
  }
  await machine(f, c);
  const cancelled = await submit();
  const cancel = input => ({ requestId: input.request.requestId, revision: input.request.revision + 1 });
  await admin(f, node, '/cancel', cancel(cancelled));
  assert.equal((await machine(f, c)).status, 'idle');
  const input = await submit();
  await machine(f, c, { ...poll, target: { ...target, project: 'another' } });
  const results = await Promise.all([machine(f, c), machine(f, c)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['claimed', 'delivery']);
  const { planDigest, ...fields } = results.find(r => r.input).input;
  assert.equal(planDigest, 'sha256:' + createHash('sha256').update(JSON.stringify(fields)).digest('hex'));
  assert.deepEqual({ ...fields, planDigest }, input);
  await admin(f, node, '/cancel', cancel(input), 409);
  const proof = { protocolVersion: 2, requestId: input.request.requestId, planDigest, outcome: 'healthy', image };
  await machine(f, c, { ...proof, image: previous }, 409);
  await machine(f, c, { ...proof, planDigest: previous }, 409);
  await f.restart(); assert.equal((await machine(f, c)).status, 'claimed');
  for (let i = 0; i < 2; i++) assert.equal((await machine(f, c, proof)).status, 'healthy');
  await machine(f, c, { ...proof, outcome: 'unknown', image: null }, 409);
  const unknown = await submit(); await machine(f, c);
  await machine(f, c, { ...proof, requestId: unknown.request.requestId, planDigest: unknown.planDigest, outcome: 'unknown', image: null });
  const state = (await admin(f, node)).result;
  assert.deepEqual(state.jobs.map(j => j.status), ['cancelled', 'healthy', 'unknown']);
  await admin(f, node, '/preview', request(state.revision), 409);
  assert.equal((await machine(f, c)).status, 'unknown');
  assert.ok(!JSON.stringify(state).includes(c.token));
});
