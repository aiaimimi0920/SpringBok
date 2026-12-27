import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { issuer, origin as adminOrigin } from './admin-fixture.mjs';
import { serviceFixture, updatedSha } from './service-fixture.mjs';
import { policy, sourceSha } from './sba-fixture.mjs';
import { fakeToken } from './connections-fixture.mjs';
import { domainMigrationCase } from './domain-migration-suite.mjs';
import { configurePreviewFixture } from './preview-fixture.mjs';

const apiOrigin = 'https://deployment-api.example.invalid';
const rawKey = 'sbk_' + 'b'.repeat(64);
const ownerActor = createHash('sha256').update(JSON.stringify([issuer, 'owner-subject'])).digest('hex');
const digest = value => createHash('sha256').update(value).digest('hex');
const approval = () => ({ ownerActor, keySha256: digest(rawKey), issuedAt: Date.now() - 1000, expiresAt: Date.now() + 3600000 });
const submitBody = ({ executionEnabled, ...body }) => body;

async function apiFixture(t, { permanent = false } = {}) {
  const grant = permanent ? { ...approval(), issuedAt: Date.now() - 365 * 86400000, expiresAt: null } : approval();
  const fixture = await serviceFixture({ SBA_API_ORIGIN: apiOrigin, SBA_DEPLOYMENT_API: JSON.stringify(grant) });
  const { f } = fixture;
  t.after(() => f.close());
  const call = async (path, { key = rawKey, body, headers = {}, method = body === undefined ? 'GET' : 'POST', origin = apiOrigin } = {}) => {
    const response = await f.mf.dispatchFetch(origin + path, { method, headers: {
      ...(key === null ? {} : { authorization: 'Bearer ' + key }),
      ...(body === undefined ? {} : { 'content-type': 'application/json', origin: apiOrigin }), ...headers,
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: () => JSON.parse(text) };
  };
  const session = async () => {
    const response = await call('/api/v1/session');
    assert.equal(response.status, 200, response.text);
    return response.json();
  };
  const post = async (route, body, csrf) => call('/api/v1/deployments/' + route, { body, headers: { 'x-csrf-token': csrf } });
  const configure = async changes => { Object.assign(f.bindings, changes); await f.restart(); };
  return { ...fixture, grant, call, session, post, configure };
}

test('deployment key can distinguish an early refusal but receives no blocker IDs', async t => {
  const x = await apiFixture(t), { csrf } = await x.session();
  const account = 'a'.repeat(32), ns = await x.f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS');
  await ns.get(ns.idFromName('deployment-account/v1/' + account)).claim(ownerActor, 'dc-' + '7'.repeat(32), account, 'other/repo/env', [], 'a'.repeat(64));
  const ticket = submitBody((await x.post('plan', x.input, csrf)).json());
  const blocked = await x.post('submit', ticket, csrf);
  assert.equal(blocked.status, 409);
  assert.deepEqual(blocked.json(), { error: 'account-lane-busy', taskId: ticket.taskId, reservation: 'not-attempted', blockingTaskIds: [] });
  assert.equal(x.state.dispatches, 0);
});

test('explicit registered domain migration preserves the instance, data, retained claims, isolated previews and subsequent updates', async t => {
  await domainMigrationCase(await apiFixture(t));
});
test('reserved domain migration resumes only the approved task and revalidates the original Zone choices', async t => {
  await domainMigrationCase(await apiFixture(t),true);
});

test('deployment API session and readonly indexes use the configured owner without Access or secret disclosure', async t => {
  const { f, state, grant, call, session, auth } = await apiFixture(t), before = state.requests.length;
  const result = await session();
  assert.equal(result.ownerId, auth.ownerId);
  assert.match(result.csrf, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.authentication, { type: 'deployment-api-key', expiresAt: grant.expiresAt });
  assert.deepEqual(Object.keys(result).sort(), ['authentication', 'csrf', 'ownerId']);
  for (const path of ['/connections', '/resources', '/deployments', '/deployments/services']) {
    const response = await call('/api/v1' + path);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    for (const secret of [rawKey, grant.keySha256, fakeToken, f.bindings.CONNECTIONS_ENCRYPTION_KEY]) assert.ok(!response.text.includes(secret));
  }
  const connections = (await call('/api/v1/connections')).json().connections;
  assert.equal(connections.length, 3);
  assert.equal((await call('/api/v1/resources')).json().resources.length, 1);
  assert.equal(state.requests.length, before, 'API authentication and snapshots do not fetch Access keys or provider credentials');
});

test('deployment API configuration defaults closed and requires an independent exact HTTPS origin', async t => {
  const { call, configure, grant } = await apiFixture(t);
  for (const changes of [
    { SBA_API_ORIGIN: '' }, { SBA_API_ORIGIN: adminOrigin }, { SBA_API_ORIGIN: policy.runnerOrigin },
    { SBA_API_ORIGIN: 'http://deployment-api.example.invalid' }, { SBA_API_ORIGIN: apiOrigin + '/' },
    { SBA_API_ORIGIN: apiOrigin + '/path' }, { SBA_API_ORIGIN: apiOrigin + '?key=value' },
    { SBA_API_ORIGIN: 'https://user@deployment-api.example.invalid' }, { ENABLE_ADMIN: 'no' },
    { SBA_DEPLOYMENT_API: '' }, { SBA_POLICY: 'null' },
  ]) {
    await configure({ ENABLE_ADMIN: 'yes', SBA_API_ORIGIN: apiOrigin, SBA_DEPLOYMENT_API: JSON.stringify(grant), SBA_POLICY: JSON.stringify(policy), ...changes });
    for (const path of ['/api/v1', '/api/v1/session', '/api/v1/unknown']) {
      const response = await call(path);
      assert.equal(response.status, 403, JSON.stringify(changes) + ': ' + response.text);
      assert.deepEqual(response.json(), { error: 'deployment-api-disabled' });
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
  }
});

test('deployment API grant requires four valid fields and finite grants retain the ninety day limit', async t => {
  const { call, configure, grant } = await apiFixture(t), now = Date.now();
  for (const value of [
    null, [], { ...grant, extra: true }, { ...grant, ownerActor: 'raw-owner' },
    { ...grant, keySha256: rawKey }, { ...grant, keySha256: 'A'.repeat(64) },
    { ...grant, issuedAt: 0 }, { ...grant, issuedAt: now + 60000 }, { ...grant, issuedAt: 1.5 },
    { ...grant, expiresAt: now - 1 }, { ...grant, expiresAt: Number.MAX_SAFE_INTEGER + 1 },
    { ...grant, expiresAt: false }, { ...grant, expiresAt: 'null' }, { ...grant, expiresAt: 0 },
    { ...grant, expiresAt: grant.issuedAt + 90 * 86400000 + 1 },
    (({ keySha256, ...rest }) => rest)(grant),
    (({ expiresAt, ...rest }) => rest)(grant),
  ]) {
    await configure({ SBA_DEPLOYMENT_API: JSON.stringify(value) });
    const response = await call('/api/v1/session');
    assert.equal(response.status, 403, JSON.stringify(value) + ': ' + response.text);
    assert.deepEqual(response.json(), { error: 'deployment-api-disabled' });
  }
  await configure({ SBA_DEPLOYMENT_API: JSON.stringify({ ...grant, expiresAt: grant.issuedAt + 90 * 86400000 }) });
  assert.equal((await call('/api/v1/session')).status, 200);
  await configure({ SBA_DEPLOYMENT_API: 'x'.repeat(2049) });
  assert.equal((await call('/api/v1/session')).status, 403);
});

test('deployment API permanent grants explicitly use null and remain revocable after restart', async t => {
  const { grant, session, call, configure, f } = await apiFixture(t, { permanent: true });
  const first = await session();
  assert.deepEqual(first.authentication, { type: 'deployment-api-key', expiresAt: null });
  await f.restart();
  assert.equal((await session()).csrf, first.csrf);
  await configure({ SBA_DEPLOYMENT_API: JSON.stringify({ ...grant, expiresAt: Date.now() + 3600000, issuedAt: Date.now() - 1000 }) });
  assert.notEqual((await session()).csrf, first.csrf);
  await configure({ SBA_DEPLOYMENT_API: '' });
  assert.equal((await call('/api/v1/session')).status, 403);
});

test('deployment API authenticates only the exact bearer format and returns fixed credential errors', async t => {
  const { call, f } = await apiFixture(t);
  for (const key of [null, '', 'b'.repeat(64), 'sbk_' + 'c'.repeat(64), 'sbk_' + 'B'.repeat(64), rawKey + 'x', rawKey.repeat(200)]) {
    const response = await call('/api/v1/session', { key });
    assert.equal(response.status, 401);
    assert.deepEqual(response.json(), { error: 'deployment-api-unauthorized' });
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  for (const authorization of ['bearer ' + rawKey, 'Basic ' + rawKey, 'Bearer  ' + rawKey, 'Bearer ' + rawKey + ', Bearer ' + rawKey]) {
    assert.equal((await call('/api/v1/session', { headers: { authorization } })).status, 401);
  }
  assert.equal((await call('/api/v1/session', { key: null, headers: { 'cf-access-jwt-assertion': f.jwt() } })).status, 401);
});

test('deployment API rejects queries, cookies, foreign origins and browser fetch contexts', async t => {
  const { call, session, post, input } = await apiFixture(t), auth = await session();
  for (const path of ['/api/v1/session?key=value', '/api/v1/session?']) assert.equal((await call(path)).status, 403, path);
  // Miniflare's HTTP transport removes a completely empty Cookie header.
  for (const headers of [{ cookie: 'session=' }, { cookie: 'session=synthetic' }, { origin: adminOrigin }, { origin: 'null' },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'same-origin' }]) {
    assert.equal((await call('/api/v1/session', { headers })).status, 403, JSON.stringify(headers));
  }
  for (const origin of [adminOrigin, policy.runnerOrigin, 'https://other.example.invalid']) assert.equal((await call('/api/v1/session', { origin })).status, 403);
  assert.equal((await call('/api/v1/session', { headers: { origin: apiOrigin, 'sec-fetch-site': 'none' } })).status, 200);
  for (const headers of [{}, { 'x-csrf-token': auth.csrf, origin: '' }, { 'x-csrf-token': 'f'.repeat(64) }]) {
    assert.equal((await call('/api/v1/deployments/plan', { body: input, headers })).status, 403);
  }
  assert.equal((await post('plan', input, auth.csrf)).status, 200);
});

test('deployment API allows only exact deployment routes and cannot mutate connections or resources', async t => {
  const { f, call, session, state } = await apiFixture(t), auth = await session();
  const beforeConnections = (await call('/api/v1/connections')).text, beforeResources = (await call('/api/v1/resources')).text;
  for (const [route, body] of [['plan', { action: 'supersede' }], ['submit', { draft: { action: 'supersede' } }]]) {
    assert.equal((await call('/api/v1/deployments/' + route, { body, headers: { 'x-csrf-token': auth.csrf } })).status, 403);
  }
  for (const path of ['/api/v1', '/api/v1/', '/api/v1/state', '/api/v1/sba/session', '/api/v1/sba/state', '/api/v1/servers',
    '/api/v1/enrollments', '/api/v1/nodes/test/heartbeat', '/api/v1/deployments/state', '/api/v1/connections/extra', '/api/v1/resources/extra',
    '/api/v1/deployments/services/extra', '/api/v1/deployments/plan/extra']) assert.equal((await call(path)).status, 403, path);
  for (const route of ['cancel-unstarted', 'resume-plan', 'resume-submit', 'import-preview', 'import-submit',
    'delete-plan', 'delete-submit', 'delete-reconcile', 'retire-plan', 'retire-submit', 'observe-plan', 'observe-submit', 'repair', 'new-route']) {
    assert.equal((await call('/api/v1/deployments/' + route, { body: {}, headers: { 'x-csrf-token': auth.csrf } })).status, 403, route);
  }
  for (const path of ['/api/v1/session', '/api/v1/connections', '/api/v1/resources', '/api/v1/deployments', '/api/v1/deployments/services']) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      assert.equal((await call(path, { method, body: {}, headers: { 'x-csrf-token': auth.csrf } })).status, 403, method + ' ' + path);
    }
  }
  assert.equal((await call('/api/v1/deployments/plan', { method: 'OPTIONS' })).status, 403);
  assert.equal((await call('/api/v1/deployments/plan', { method: 'HEAD' })).status, 403);
  assert.equal((await call('/api/v1/connections')).text, beforeConnections);
  assert.equal((await call('/api/v1/resources')).text, beforeResources);
  assert.equal(state.dispatches, 0);
  assert.equal((await f.call('/api/admin/state')).status, 200);
});

test('deployment API does not weaken human Access or expose management pages on its own origin', async t => {
  const { f, call } = await apiFixture(t);
  for (const path of ['/', '/services', '/deploy', '/settings', '/api/admin/state', '/api/admin/connections']) {
    assert.equal((await call(path, { origin: apiOrigin })).status, 403, path);
    assert.equal((await f.call(path, { token: null, headers: { authorization: 'Bearer ' + rawKey } })).status, 403, path);
    assert.equal((await f.call(path)).status, 200, path);
  }
});

test('deployment API body scope rejects repair, preview cleanup, recovery and unexpected submit fields before dispatch', async t => {
  const { input, call, session, post, state } = await apiFixture(t), auth = await session();
  for (const action of ['rehearse', 'destroy-preview', 'repair', 'deploy', 'update', 'import', 'application-secrets', undefined]) {
    assert.equal((await post('plan', { ...input, action }, auth.csrf)).status, 403, String(action));
    assert.equal((await post('submit', { draft: { ...input, action } }, auth.csrf)).status, 403, String(action));
  }
  const plan = (await post('plan', input, auth.csrf)).json();
  assert.equal((await post('submit', plan, auth.csrf)).status, 409, 'executionEnabled is not part of the submit contract');
  assert.equal((await post('submit', { ...submitBody(plan), ownerActor: 'f'.repeat(64) }, auth.csrf)).status, 409);
  assert.equal((await call('/api/v1/deployments/plan', { body: input, headers: { 'content-type': 'text/plain', 'x-csrf-token': auth.csrf } })).status, 409);
  assert.equal(state.dispatches, 0);
});

test('deployment API key rotation, window changes and revocation invalidate old session and confirmation proofs', async t => {
  const { grant, configure, call, session, post, input, state } = await apiFixture(t), first = await session();
  const planned = await post('plan', input, first.csrf);
  assert.equal(planned.status, 200, planned.text);
  const plan = submitBody(planned.json());
  const changed = { ...grant, issuedAt: grant.issuedAt - 1000, expiresAt: null };
  await configure({ SBA_DEPLOYMENT_API: JSON.stringify(changed) });
  const next = await session();
  assert.notEqual(next.csrf, first.csrf);
  assert.equal((await post('submit', plan, first.csrf)).status, 403);
  assert.equal((await post('submit', plan, next.csrf)).status, 409, 'current csrf cannot rescue an old confirmation');
  const rotatedKey = 'sbk_' + 'e'.repeat(64);
  await configure({ SBA_DEPLOYMENT_API: JSON.stringify({ ...changed, keySha256: digest(rotatedKey) }) });
  assert.equal((await call('/api/v1/session')).status, 401);
  const rotated = (await call('/api/v1/session', { key: rotatedKey })).json();
  assert.notEqual(rotated.csrf, next.csrf);
  assert.equal((await call('/api/v1/deployments/submit', { key: rotatedKey, body: plan, headers: { 'x-csrf-token': rotated.csrf } })).status, 409);
  await configure({ SBA_DEPLOYMENT_API: '' });
  assert.equal((await call('/api/v1/deployments/state', { key: rotatedKey, body: { taskId: plan.taskId }, headers: { 'x-csrf-token': rotated.csrf } })).status, 403);
  assert.equal(state.dispatches, 0);
});

test('deployment API configured owner is isolated and cannot be selected through request bodies', async t => {
  const { grant, configure, call, session, post, input, github, state } = await apiFixture(t), first = await session();
  const planned = (await post('plan', input, first.csrf)).json(), foreignOwner = 'f'.repeat(64);
  await configure({ SBA_DEPLOYMENT_API: JSON.stringify({ ...grant, ownerActor: foreignOwner }) });
  const foreign = await session();
  assert.equal(foreign.ownerId, foreignOwner);
  assert.notEqual(foreign.csrf, first.csrf);
  assert.deepEqual((await call('/api/v1/connections')).json().connections, []);
  assert.deepEqual((await call('/api/v1/resources')).json().resources, []);
  assert.equal((await post('catalog', { github, cursor: '' }, foreign.csrf)).status, 409);
  assert.equal((await post('plan', { ...input, ownerActor }, foreign.csrf)).status, 409);
  assert.equal((await post('plan', input, foreign.csrf)).status, 409);
  assert.equal((await post('submit', submitBody(planned), foreign.csrf)).status, 409);
  assert.equal(state.dispatches, 0);
});

test('deployment API permanent key discovery, deploy, update and verification preserve the existing execution chain', async t => {
  const { f, call, session, post, input, github, state, machine, receipt } = await apiFixture(t, { permanent: true }), auth = await session();
  const catalog = await post('catalog', { github, cursor: '' }, auth.csrf);
  assert.equal(catalog.status, 200, catalog.text);
  assert.equal(catalog.json().items.length, 4);
  assert.equal((await post('versions', { github, repository: 'owner/repo', cursor: '' }, auth.csrf)).status, 200);
  assert.equal((await post('application', { github, repository: 'owner/repo', sourceSha: null }, auth.csrf)).json().sourceSha, sourceSha);
  const application = await post('plan', { action: 'application', github, repository: 'owner/repo', sourceSha }, auth.csrf);
  assert.equal(application.status, 200, application.text);
  assert.equal(application.json().manifest.version, '1.0.0');
  const planned = await post('plan', { ...input, github, repository: 'owner/repo' }, auth.csrf);
  assert.equal(planned.status, 200, planned.text);
  const first = planned.json(), submit = plan => post('submit', submitBody(plan), auth.csrf);
  const submissions = await Promise.all([submit(first), submit(first)]);
  assert.ok(submissions.every(result => result.status === 200), JSON.stringify(submissions));
  assert.equal(state.dispatches, 1);
  const permit = await (await machine()).json();
  assert.deepEqual(permit.secrets, { CLOUDFLARE_API_TOKEN: fakeToken });
  assert.equal((await machine()).status, 403);
  receipt(permit, 'deployed-unverified');
  assert.equal((await post('reconcile', { taskId: first.taskId }, auth.csrf)).json().job.status, 'deployed-unverified');
  assert.equal((await post('state', { taskId: first.taskId }, auth.csrf)).json().taskId, first.taskId);
  await f.restart();
  assert.equal((await submit(first)).status, 200);
  assert.equal(state.dispatches, 1);
  const nextResponse = await post('plan', { ...input, github, repository: 'owner/repo', sourceSha: updatedSha,
    instance: { id: first.taskId, previousTaskId: first.taskId } }, auth.csrf);
  assert.equal(nextResponse.status, 200, nextResponse.text);
  const next = nextResponse.json();
  assert.equal(next.draft.action, 'preview');
  assert.equal(next.plan.operation.action, 'update');
  assert.equal((await submit(next)).status, 200);
  assert.equal(state.dispatches, 2);
  assert.equal(state.request.action, 'update');
  receipt(await (await machine()).json(), 'deployed-unverified');
  assert.equal((await post('reconcile', { taskId: next.taskId }, auth.csrf)).json().job.status, 'deployed-unverified');
  const verification = { instanceId: first.taskId, previousTaskId: next.taskId };
  const verifies = await Promise.all([post('verify', verification, auth.csrf), post('verify', verification, auth.csrf)]);
  assert.ok(verifies.every(result => result.status === 200), JSON.stringify(verifies));
  assert.equal(state.dispatches, 3);
  assert.equal(state.request.action, 'verify');
  const verificationPermit = await (await machine()).json();
  assert.deepEqual(verificationPermit.secrets, { CLOUDFLARE_API_TOKEN: 'verification-not-applicable' });
  receipt(verificationPermit);
  const complete = (await post('service-state', { instanceId: first.taskId, reconcile: true }, auth.csrf)).json();
  assert.equal(complete.verification.status, 'succeeded');
  assert.equal(complete.job.status, 'deployed-unverified');
  assert.equal((await post('verify', verification, auth.csrf)).status, 200);
  assert.equal(state.dispatches, 3);
  assert.equal((await call('/api/v1/deployments/services')).json().services.length, 1);
  for (const response of [catalog, application, planned, nextResponse, await call('/api/v1/deployments/services')]) {
    assert.ok(!response.text.includes(rawKey));
    assert.ok(!response.text.includes(fakeToken));
  }
});

test('deployment API key can restart unstarted deploy/update runs before permit consumption while rejecting executed or preview tasks', async t => {
  const fixture = configurePreviewFixture(await apiFixture(t, { permanent: true }));
  const { f, session, post, input, github, state, machine, complete, token, service, submit } = fixture;
  const auth = await session();
  const first = (await post('plan', { ...input, github, repository: 'owner/repo' }, auth.csrf)).json();
  assert.equal((await post('submit', submitBody(first), auth.csrf)).status, 200);
  complete(await (await machine()).json());
  await post('service-state', { instanceId: first.taskId, reconcile: true }, auth.csrf);

  const next = (await post('plan', { ...input, github, repository: 'owner/repo', sourceSha: updatedSha,
    instance: { id: first.taskId, previousTaskId: first.taskId } }, auth.csrf)).json();
  assert.equal((await post('submit', submitBody(next), auth.csrf)).status, 200);

  const original = state.provider;
  state.failRun = true;
  state.provider = async (request, context) => {
    const url = request.url;
    const runMatch = url.match(/\/actions\/runs\/(\d+)(\/artifacts\?per_page=100)?$/);
    if (runMatch && runMatch[1] !== '456') {
      const runId = Number(runMatch[1]);
      if (runMatch[2]) {
        const res = await original(new Request(url.replace(`/runs/${runId}/`, '/runs/456/'), request), context);
        const body = await res.json();
        body.artifacts = body.artifacts.map(a => ({ ...a, workflow_run: { ...a.workflow_run, id: runId } }));
        return Response.json(body);
      }
      const response = await original(new Request(url.replace(`/runs/${runId}`, '/runs/456'), request), context);
      const value = await response.json();
      const status = state.failRun ? 'completed' : state.runStatus;
      const conclusion = state.failRun ? 'failure' : (state.runStatus === 'completed' ? 'success' : null);
      return Response.json({ ...value, id: runId, status, conclusion });
    }
    const response = await original(request, context);
    if (url.endsWith('/actions/runs/456') && state.failRun) return Response.json({ ...await response.json(), status: 'completed', conclusion: 'failure' });
    if (url.endsWith('/dispatches')) {
      const id = state.nextRunId = (state.nextRunId ?? 788) + 1;
      return Response.json({ ...await response.json(), workflow_run_id: id,
        run_url: 'https://api.github.com/repos/owner/executor/actions/runs/' + id,
        html_url: 'https://github.com/owner/executor/actions/runs/' + id });
    }
    return response;
  };

  // Already-executed task cannot be restarted via deployment API key
  assert.equal((await post('restart-plan', { taskId: first.taskId }, auth.csrf)).status, 409);

  // Unstarted update task can be planned and restarted once via deployment API key
  const restartPlan = await post('restart-plan', { taskId: next.taskId }, auth.csrf);
  assert.equal(restartPlan.status, 200, restartPlan.text);
  const { instance: _inst, ...restartBody } = restartPlan.json();
  assert.equal((await post('restart-submit', restartPlan.json(), auth.csrf)).status, 409, 'instance field is not part of restart-submit');
  const restarted = await post('restart-submit', restartBody, auth.csrf);
  assert.equal(restarted.status, 200, restarted.text);
  assert.equal(restarted.json().job.runId, 789);
  assert.equal(state.dispatches, 3);

  // Old run is permanently fenced, new run succeeds, and after permit consumption restart is rejected
  assert.equal((await machine()).status, 403);
  state.failRun = false;
  const permitResp = await machine('permit', { headers: { authorization: `Bearer ${token({ run_id: '789' })}`, 'content-type': 'application/json' } });
  assert.equal(permitResp.status, 200);
  assert.equal((await post('restart-plan', { taskId: next.taskId }, auth.csrf)).status, 409);
  const permit = await permitResp.json();
  const { zip } = await import('../sba-zip-fixture.mjs');
  state.archive = zip({
    schemaVersion: 1, runId: 789, runAttempt: 1, executorSha: state.executorSha,
    requestDigest: state.digest, permitId: permit.permitId,
    result: {
      schemaVersion: state.request.schemaVersion, taskId: state.request.taskId, action: state.request.action,
      sourceSha: state.request.sourceSha, applicationVersion: state.request.applicationVersion,
      status: 'succeeded', checks: [{ id: 'backup-created', passed: true }, { id: 'data-preserved', passed: true }],
    },
  });
  state.runStatus = 'completed';
  const settled = (await post('service-state', { instanceId: first.taskId, reconcile: true }, auth.csrf)).json();
  assert.equal(settled.job.status, 'succeeded');

  // Preview tasks created via human admin remain rejected on deployment API key restart
  state.updateVersion = '3.0.0';
  const previewPlan = await service('plan', { action: 'rehearse', instanceId: first.taskId, previousTaskId: next.taskId,
    sourceSha: '5'.repeat(40), environment: 'test-123456789abc' });
  assert.equal(previewPlan.status, 200, previewPlan.text);
  const preview = previewPlan.json();
  assert.equal((await submit(preview)).status, 200);
  state.failRun = true;
  assert.equal((await post('restart-plan', { taskId: preview.taskId }, auth.csrf)).status, 409);
  await f.restart();
});
