import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { adminFixture, origin as adminOrigin, issuer } from './admin-fixture.mjs';
import { serviceFixture } from './service-fixture.mjs';
import { previewFixture, blockedUpdate } from './preview-fixture.mjs';
import { fakeToken } from './connections-fixture.mjs';
import { deletionProvider } from './service-deletion-fixture.mjs';
import { joinChallengeDigest } from '../../cloud/enrollment-contract.mjs';
import { openManagementClient } from '../../src/management-client.mjs';
import { policy } from './sba-fixture.mjs';
import { snapshotCommand } from '../../scripts/control-snapshot.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlink } from 'node:fs/promises';

const origin = 'https://management.example.invalid', prefix = '/api/v1/admin';
const random = () => randomBytes(32).toString('hex');
const hash = text => createHash('sha256').update(text).digest('hex');
const ownerActor = hash(JSON.stringify([issuer, 'owner-subject']));
const key = 'sbm_' + random(), limited = 'sbk_' + random();

async function fixture(t, factory = adminFixture, flags = {}) {
  const grant = { ownerActor, keySha256: hash(key), proofKey: random(), issuedAt: Date.now() - 1000, expiresAt: Date.now() + 600000 };
  const { proofKey, ...deployment } = grant;
  const result = await factory({ SBA_API_ORIGIN: origin, SBA_MANAGEMENT_API: JSON.stringify(grant),
    SBA_DEPLOYMENT_API: JSON.stringify({ ...deployment, keySha256: hash(limited) }), ...flags });
  const f = result.f ?? result;
  t.after(() => f.close());
  let csrf;
  const call = async (path, body, options = {}) => {
    const response = await f.mf.dispatchFetch((options.origin ?? origin) + (options.prefix ?? prefix) + path, {
      method: options.method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { authorization: `Bearer ${options.key ?? key}`, ...(body === undefined ? {} : {
        origin, 'content-type': 'application/json', 'x-csrf-token': csrf ?? '',
      }), ...options.headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    for (const secret of [key, limited, grant.keySha256, proofKey, fakeToken]) assert.ok(!text.includes(secret));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    return { status: response.status, value: JSON.parse(text) };
  };
  const ok = async (...args) => {
    const { status, value } = await call(...args);
    assert.equal(status, 200, `${args[0]}: ${value.error}`);
    return value;
  };
  const session = async () => {
    const value = await ok('/session');
    csrf = value.csrf;
    return value;
  };
  return { ...result, f, grant, call, ok, getSession: session };
}

test('recovery index is opt-in, management-only, scoped and encrypted before writing', async t => {
  const path = '/recovery-snapshot';
  const disabled = await fixture(t, serviceFixture);
  assert.equal((await disabled.call(path)).status, 403);
  const { ok, call, f, getSession, input } = await fixture(t, serviceFixture, { ENABLE_RECOVERY_SNAPSHOT: 'yes' });
  assert.ok((await getSession()).routes.GET.includes(path));
  assert.equal((await call(path, undefined, { key: limited })).status, 401);
  assert.equal((await call(path, {})).status, 403);
  assert.notEqual((await f.call('/api/admin' + path)).status, 200);
  const account = 'a'.repeat(32), other = 'dc-' + randomUUID().replaceAll('-', '');
  const ns = await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS');
  const locks = ns.get(ns.idFromName('deployment-account/v1/' + account));
  await locks.claim(random(), other, account, 'invisible/repo/env', ['invisible'], random());
  assert.ok(!JSON.stringify(await ok(path)).includes(other));
  await locks.release(other);
  const { executionEnabled, ...ticket } = await ok('/deployments/plan', input);
  await ok('/deployments/submit', ticket);
  const index = await ok(path), lock = index.locks.find(row => row.account === account);
  assert.equal(index.owner, ownerActor);
  assert.ok(index.vault.connections.length >= 2);
  assert.equal(index.vault.deployments[0].task, ticket.taskId);
  assert.deepEqual(lock.active, [{ task: ticket.taskId }]);
  assert.equal(lock.claims.length, 1);
  assert.ok(lock.reservations.length > 0);
  assert.doesNotMatch(JSON.stringify(index), /invisible|sealed|proofKey|encryptionKey|executionPlan/i);
  const file = join(tmpdir(), randomUUID() + '.sbk');
  const env = { SBA_API_ORIGIN: origin, SBA_OWNER_ID: ownerActor, SBA_MANAGEMENT_KEY: key, SPRINGBOK_SNAPSHOT_KEY: random() };
  const options = { fetchImpl: (url, init) => f.mf.dispatchFetch(url, init) };
  const summary = await snapshotCommand(['export', file], env, options);
  t.after(() => unlink(file));
  assert.ok(!(await readFile(file)).includes(ticket.taskId));
  assert.deepEqual(await snapshotCommand(['verify', file], { ...env, SBA_MANAGEMENT_KEY: undefined }), summary);
  await assert.rejects(snapshotCommand(['export', file], env, options), { code: 'EEXIST' });
});

test('shared API guides cover deployment operations advertised by the management session', async t => {
  const { getSession } = await fixture(t);
  const { routes } = await getSession();
  const guide = name => readFile(new URL(`../../ai-docs/${name}.md`, import.meta.url), 'utf8');
  const [deployment, management] = await Promise.all([guide('api'), guide('management-api')]);
  const shared = [...deployment.matchAll(/^\| POST \/api\/v1(\/deployments\/[a-z-]+) \|/gm)].map(match => match[1]);
  const extra = management.split('\n').filter(line => line.startsWith('| /deployments/'))
    .flatMap(line => line.split('|')[1].trim().split('、'));
  assert.deepEqual(new Set([...shared, ...extra]), new Set(routes.POST.filter(route => route.startsWith('/deployments/'))));
});

test('management client exposes only bounded same-owner blockers and does not retry or register on refusal', async t => {
  const x = await fixture(t, serviceFixture), { f, input, state } = x;
  const account = 'a'.repeat(32), blocker = 'dc-' + randomUUID().replaceAll('-', '');
  const ns = await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS');
  const locks = ns.get(ns.idFromName('deployment-account/v1/' + account));
  await locks.claim(ownerActor, blocker, account, 'other/repo/env', [], 'a'.repeat(64));
  let submits = 0;
  const client = await openManagementClient({ origin, apiKey: key, ownerId: ownerActor }, { fetchImpl(url, options) {
    if (url.endsWith('/deployments/submit')) submits++;
    return f.mf.dispatchFetch(url, options);
  } });
  const { executionEnabled, ...ticket } = await client.post('/deployments/plan', input);
  await assert.rejects(client.post('/deployments/submit', ticket), { status: 409, code: 'account-lane-busy',
    taskId: ticket.taskId, reservation: 'not-attempted', blockingTaskIds: [blocker] });
  assert.deepEqual((await client.get('/deployments/services')).services, []);
  assert.equal(submits, 1); assert.equal(state.dispatches, 0);
  await locks.release(blocker);
  await client.post('/deployments/submit', ticket);
  assert.equal(state.dispatches, 1);
  const current = await client.post('/deployments/service-state', { instanceId: ticket.taskId, reconcile: false });
  assert.equal(current.status ?? current.job?.status, 'dispatched');
});

test('management grant can review and replace an unstarted update without a new instance', async t => {
  const f = await fixture(t, previewFixture);
  const { draft, update } = await blockedUpdate(f);
  f.state.finalVersion = '3.0.0';
  await f.getSession();
  const { executionEnabled, ...body } = await f.ok('/deployments/plan', draft);
  assert.equal(executionEnabled, true);
  assert.equal(body.plan.supersedes.taskId, update.taskId);
  assert.equal(body.plan.operation.previousTaskId, draft.instanceId);
  await f.ok('/deployments/submit', body);
  const old = await f.ok('/deployments/state', { taskId: update.taskId });
  assert.equal(old.status, 'superseded');
  assert.equal(old.supersededBy, body.taskId);
  assert.equal(f.state.dispatches, 2);
});

test('management grants are explicit, independently revocable and cannot share browser, runner or deployment identities', async t => {
  const { f, grant, call, getSession } = await fixture(t, serviceFixture);
  const auth = await getSession();
  assert.deepEqual(auth.authentication, { type: 'management-api-key', expiresAt: grant.expiresAt });
  assert.equal(auth.adminOrigin, adminOrigin); assert.equal(auth.ownerId, ownerActor);
  for (const options of [{ origin: adminOrigin }, { origin: policy.runnerOrigin }, { headers: { cookie: 'a=b' } },
    { headers: { 'cf-access-jwt-assertion': f.jwt() } }, { headers: { 'sec-fetch-site': 'same-origin' } }, { headers: { origin: adminOrigin } }]) {
    assert.equal((await call('/session', undefined, options)).status, 403);
  }
  for (const path of ['/session?', '/session?x=1', '/deploy.html', '/sba/session', '/enrollments/bogus', '/nodes/invalid/heartbeat']) {
    assert.equal((await call(path)).status, 403, path);
  }
  for (const path of ['/deployments/cancel-unstarted', '/sba/recover-authorized', '/sba/import-preview', '/state', '/nodes/' + randomUUID() + '/probe']) {
    assert.equal((await call(path, {})).status, 403, path);
  }
  assert.equal((await call('/session', undefined, { key: limited })).status, 401);
  assert.equal((await call('/session', undefined, { prefix: '/api/v1' })).status, 401);
  const old = await call('/session', undefined, { key: limited, prefix: '/api/v1' });
  assert.equal(old.status, 200);
  for (const csrf of ['', old.value.csrf, (await f.call('/api/admin/state')).json().csrf]) {
    assert.equal((await call('/resources', {}, { headers: { 'x-csrf-token': csrf } })).status, 403);
  }
  for (const value of [null, { ...grant, expiresAt: undefined }, { ...grant, expiresAt: 'null' }, { ...grant, expiresAt: 0 },
    { ...grant, issuedAt: Date.now() + 60000 }, { ...grant, expiresAt: null, issuedAt: Date.now() + 60000 },
    { ...grant, expiresAt: grant.issuedAt }, { ...grant, expiresAt: grant.issuedAt + 86400001 },
    { ...grant, proofKey: grant.keySha256 }, { ...grant, proofKey: undefined }, { ...grant, ownerActor: 'bad' }, { ...grant, extra: 1 }]) {
    f.bindings.SBA_MANAGEMENT_API = JSON.stringify(value); await f.restart();
    assert.equal((await call('/session')).status, 403);
  }
  f.bindings.SBA_MANAGEMENT_API = JSON.stringify({ ...grant, issuedAt: grant.issuedAt + 1 }); await f.restart();
  assert.equal((await call('/connections', {})).status, 403);
  assert.notEqual((await getSession()).csrf, auth.csrf);
  for (const bad of [adminOrigin, policy.runnerOrigin, origin + '/', 'http://management.example.invalid']) {
    f.bindings.SBA_API_ORIGIN = bad; await f.restart();
    assert.equal((await call('/session', undefined, { origin: bad.replace(/\/$/, '') })).status, 403);
  }
  f.bindings.SBA_API_ORIGIN = origin; delete f.bindings.SBA_MANAGEMENT_API; await f.restart();
  assert.equal((await call('/session')).status, 403);
  assert.equal((await call('/session', undefined, { key: limited, prefix: '/api/v1' })).status, 200);
});

test('permanent management grants outlive 24 hours, invalidate prior approvals and remain revocable', async t => {
  const { f, grant, getSession, call, ok, input, state, github } = await fixture(t, serviceFixture);
  const prior = await getSession();
  const { executionEnabled, ...plan } = await ok('/deployments/plan', input);
  assert.equal(executionEnabled, true);
  const permanent = { ...grant, expiresAt: null };
  f.bindings.SBA_MANAGEMENT_API = JSON.stringify(permanent); await f.restart();
  assert.equal((await call('/connections', {})).status, 403);
  const auth = await getSession();
  assert.deepEqual(auth.authentication, { type: 'management-api-key', expiresAt: null });
  assert.notEqual(auth.csrf, prior.csrf);
  assert.equal((await call('/deployments/submit', plan)).status, 409);
  assert.equal(state.dispatches, 0);

  const yearOld = { ...permanent, issuedAt: Date.now() - 365 * 86400000 };
  f.bindings.SBA_MANAGEMENT_API = JSON.stringify(yearOld); await f.restart();
  const config = { origin, apiKey: key, ownerId: ownerActor };
  const client = await openManagementClient(config, { fetchImpl: (url, options) => f.mf.dispatchFetch(url, options) });
  assert.equal(client.expiresAt, null);
  await f.restart();
  const verified = await client.post('/connections', { action: 'verify', ...github });
  assert.equal(verified.connection.id, github.id);
  f.bindings.SBA_MANAGEMENT_API = JSON.stringify({ ...yearOld, keySha256: hash('sbm_' + random()) }); await f.restart();
  await assert.rejects(client.get('/state'), { status: 401, code: 'management-api-unauthorized' });
  for (const expiresAt of [undefined, 'null', 0, Date.now() - 1000]) {
    const fetchImpl = async () => Response.json({ ...auth, authentication: { ...auth.authentication, expiresAt } });
    await assert.rejects(openManagementClient(config, { fetchImpl }), /invalid management session/);
  }
});

test('management route inventory reaches the exact UI handlers, including all signed lifecycle actions', async t => {
  const { getSession, call, f, session, state } = await fixture(t, serviceFixture);
  const { routes } = await getSession();
  const deployments = ['catalog','versions','application','service-state','verify','state','reconcile','plan','submit',
    'queue','queue-list','queue-cancel',
    'resume-plan','resume-submit','restart-plan','restart-submit','import-preview','import-submit',
    'inspect','preflight','performance','observe-plan','observe-submit','retire-plan','retire-submit','delete-plan','delete-submit','delete-reconcile'];
  const posts = ['/connections','/resources','/servers','/services','/enrollments','/enrollments/reconcile',
    '/preview','/submit','/sba/preview','/sba/submit','/sba/reconcile', ...deployments.map(name => '/deployments/' + name)];
  assert.deepEqual(routes.POST.sort(), posts.sort());
  assert.deepEqual(routes.GET.sort(), ['/session','/state','/connections','/resources','/deployments','/deployments/services',
    '/servers','/services','/sba/state','/enrollments/{serverId}','/nodes/{serverId}/heartbeat','/nodes/{serverId}/telemetry'].sort());
  for (const path of routes.GET.filter(path => path !== '/session')) {
    const expanded = path.replace('{serverId}', randomUUID());
    const browser = await f.call('/api/admin' + expanded, session), api = await call(expanded);
    assert.equal(api.status, browser.status, path);
    if (path !== '/state') assert.deepEqual(api.value, browser.json(), path);
  }
  for (const path of posts) {
    const result = await call(path, {});
    const browser = await f.call('/api/admin' + path, { ...session, body: {} });
    assert.equal(result.status, browser.status, path); assert.deepEqual(result.value, browser.json(), path);
  }
  assert.equal(state.dispatches, 0);
});

test('management catalog and client-generated enrollment work without enabling SBA', async t => {
  const { ok, getSession, call, f } = await fixture(t, adminFixture, { ENABLE_CATALOG: 'yes', ENABLE_NODE_MAILBOX: 'yes',
    ENABLE_NODE_ENROLLMENT: 'yes', ENABLE_PROTOCOL_TEST: 'no', ENABLE_FIXTURE_CYCLE: 'no' });
  const auth = await getSession();
  assert.equal((await ok('/state')).enrollmentEnabled, true);
  const create = { action: 'create', revision: (await ok('/servers')).revision, id: randomUUID(), name: 'synthetic' };
  assert.equal((await call('/servers', create, { headers: { origin: adminOrigin } })).status, 403);
  const { server } = await ok('/servers', create);
  await ok('/services', { ...create, id: randomUUID(), revision: (await ok('/servers')).revision, serverId: server.id });
  assert.equal((await ok('/services')).services.length, 1);
  const config = { origin, apiKey: key, ownerId: auth.ownerId };
  const fetchImpl = (url, options) => {
    assert.equal(options.redirect, 'error'); assert.equal(options.credentials, 'omit');
    return f.mf.dispatchFetch(url, options);
  };
  await assert.rejects(openManagementClient({ ...config, ownerId: random() }, { fetchImpl }), /invalid management session/);
  const client = await openManagementClient(config, { fetchImpl });
  assert.equal(client.expiresAt, auth.authentication.expiresAt);
  await assert.rejects(client.get('/../session'), /invalid management path/);
  await assert.rejects(client.post('/services'), /invalid management body/);
  const { seed, authorization } = await client.prepareEnrollment(server.id, (await client.get('/servers')).revision);
  const { enrollmentId: id, challenge } = seed;
  assert.equal(seed.origin, adminOrigin);
  assert.equal(authorization.challengeDigest, await joinChallengeDigest({ ownerId: auth.ownerId, nodeId: server.id }, id, challenge));
  assert.ok(!JSON.stringify(authorization).includes(challenge));
  await client.post('/enrollments', authorization);
  const status = await client.get('/enrollments/' + server.id);
  assert.equal(status.enrollment.enrollmentId, id); assert.ok(!JSON.stringify(status).includes(challenge));
  await assert.rejects(client.get('/deployments'), { status: 503, code: 'deployment-disabled' });
});

test('management key can configure secrets and deploy, but only its own signed review can delete and unknown is never replayed', async t => {
  const x = await fixture(t, serviceFixture), { ok, call, getSession, input, f, session, state } = x;
  await getSession();
  const verified = await ok('/connections', { action: 'verify', ...x.github });
  assert.equal(verified.connection.id, x.github.id);
  const secret = 'synthetic-local-only-'.repeat(300);
  const saved = await ok('/resources', { action: 'application-secrets', id: randomUUID(), repository: 'owner/repo',
    applicationId: 'demo-app', values: { APP_COOKIE_SECRET: secret } });
  assert.ok(saved.profile.id); assert.ok(!JSON.stringify(saved).includes(secret));
  assert.ok(!JSON.stringify(await ok('/resources')).includes(secret));
  const { executionEnabled, ...plan } = await ok('/deployments/plan', input);
  assert.equal(executionEnabled, true);
  assert.equal((await x.submit(plan)).status, 409);
  await ok('/deployments/submit', plan); await ok('/deployments/submit', plan);
  x.receipt(await (await x.machine()).json(), 'deployed-unverified');
  const instanceId = plan.taskId;
  assert.equal((await ok('/deployments/service-state', { instanceId, reconcile: true })).canDelete, true);
  const live = deletionProvider(x);
  const review = await ok('/deployments/delete-plan', { instanceId, previousTaskId: instanceId });
  const submit = { ...review, acceptUnverifiedReferences: false };
  assert.equal((await f.call('/api/admin/deployments/delete-submit', { ...session, body: submit })).status, 409);
  assert.equal((await call('/deployments/delete-submit', review)).status, 409);
  assert.equal(live.deletes.length, 0);
  live.lost = true;
  assert.equal((await ok('/deployments/delete-submit', submit)).status, 'delete-unknown');
  const count = live.deletes.length; assert.ok(count > 0);
  await ok('/deployments/delete-reconcile', { instanceId, operationId: review.operationId });
  await ok('/deployments/delete-submit', submit);
  assert.equal(live.deletes.length, count); assert.equal(state.dispatches, 1);
});
