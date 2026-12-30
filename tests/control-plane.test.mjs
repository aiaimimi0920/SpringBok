import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { sealSnapshot, openSnapshot } from '../scripts/control-snapshot.mjs';
import { deployControlPlane } from '../scripts/deploy-control-plane.mjs';

const random = () => randomBytes(32).toString('hex');
test('encrypted recovery indexes authenticate owner, format, ciphertext and key; unknown fields and missing scopes fail', () => {
  const owner = random(), key = random(), account = 'a'.repeat(32);
  const value = { schemaVersion: 1, owner, startedAt: 1, completedAt: 2, vault: { deployments: [], resources: [], imports: [],
    connections: [{ id: randomUUID(), provider: 'cloudflare', target: account, revision: 1, state: 'verified' }] },
    locks: [{ account, claims: [], imports: [], deletions: [], reservations: [], active: [] }] };
  const bytes = sealSnapshot(value, owner, key);
  assert.deepEqual(openSnapshot(bytes, owner, key), value);
  assert.notDeepEqual(bytes, sealSnapshot(value, owner, key));
  assert.throws(() => openSnapshot(bytes, random(), key));
  assert.throws(() => openSnapshot(bytes, owner, random()));
  for (const i of [0, 9, 25, bytes.length - 1]) {
    const altered = Buffer.from(bytes); altered[i] ^= 1;
    assert.throws(() => openSnapshot(altered, owner, key));
  }
  assert.throws(() => sealSnapshot({ ...value, locks: [] }, owner, key));
  value.vault.connections[0].sealed = random();
  assert.throws(() => sealSnapshot(value, owner, key));
});

function provider() {
  const base = randomUUID(), candidate = randomUUID(), origin = 'https://admin.example.invalid';
  const env = { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: random(), ADMIN_ORIGIN: origin,
    SPRINGBOK_DOMAINS: 'admin.example.invalid,runner.example.invalid,api.example.invalid',
    SPRINGBOK_BASE_VERSION: base, SPRINGBOK_CANDIDATE_VERSION: candidate, SPRINGBOK_MAIN_SHA: 'c'.repeat(40) };
  const bindings = [
    ...['ENABLE_ADMIN', 'ENABLE_CONNECTIONS', 'ENABLE_CONNECTED_DEPLOYMENTS', 'ENABLE_SBA'].map(name => ({ name, text: 'yes' })),
    { name: 'ADMIN_ORIGIN', text: origin },
    ...Object.entries({ SBA_ENGINE: 'service', SBA_BUILDS: 'r2_bucket', ASSETS: 'assets',
      CONNECTIONS_ENCRYPTION_KEY: 'secret_text', SBA_GITHUB_TOKEN: 'secret_text' }).map(([name, type]) => ({ name, type })),
    ...['CONNECTIONS', 'CONNECTED_TASKS', 'DEPLOYMENT_LOCKS', 'SBA_TASKS', 'NODES', 'TARGET', 'REGISTRY', 'TELEMETRY']
      .map(name => ({ name, type: 'durable_object_namespace', namespace_id: randomUUID() })),
  ];
  const current = { id: base, resources: { bindings, script_runtime: { compatibility_date: '2026-07-30' }, script: { named_handlers: [{ name: 'DeploymentLocks' }] } } };
  const next = { ...structuredClone(current), id: candidate, annotations: { 'workers/message': `SpringBok main ${env.SPRINGBOK_MAIN_SHA}` } };
  const state = { current, next, active: base, posts: 0, reads: 0, env,
    hosts: env.SPRINGBOK_DOMAINS.split(',').map(hostname => ({ service: 'springbok', hostname })) };
  const api = async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(new URL(url).origin, 'https://api.cloudflare.com');
    assert.equal(init.headers.authorization, `Bearer ${env.CLOUDFLARE_API_TOKEN}`);
    const path = new URL(url).pathname.split('/workers/')[1];
    if (init.method === 'POST') {
      assert.equal(path, 'scripts/springbok/deployments');
      assert.deepEqual(JSON.parse(init.body).versions, [{ version_id: candidate, percentage: 100 }]);
      state.posts++;
      state.active = candidate;
      if (state.dropAck) throw new Error('dropped');
    }
    if (path.endsWith('/deployments') && ++state.reads === 2) state.race?.();
    const result = { domains: state.hosts, 'scripts/springbok/schedules': { schedules: [] },
      'scripts/springbok/subdomain': { enabled: false, previews_enabled: false },
      'scripts/springbok/deployments': { deployments: [{ versions: [{ version_id: state.active, percentage: 100 }] }] },
      ['scripts/springbok/versions/' + base]: current, ['scripts/springbok/versions/' + candidate]: next }[path];
    assert.ok(result);
    return Response.json({ success: true, result });
  };
  state.run = (...args) => deployControlPlane(env, args, api);
  return state;
}

test('promotion defaults to read-only, tolerates binding order and confirms a single 100% switch', async () => {
  const state = provider();
  state.next.resources.bindings.reverse();
  assert.equal((await state.run()).status, 'checked');
  assert.equal(state.posts, 0);
  assert.equal((await state.run('--promote')).status, 'promoted');
  assert.equal(state.posts, 1);
});

test('template defaults, binding/namespace/runtime drift, stale pins and unexpected domains never promote', async () => {
  for (const mutate of [s => { s.next.resources.bindings[0].text = 'no'; }, s => s.next.resources.bindings.pop(),
    s => { s.next.resources.bindings.at(-1).namespace_id = randomUUID(); }, s => { s.next.resources.script_runtime.limits = {}; },
    s => { s.env.SPRINGBOK_MAIN_SHA = 'f'.repeat(40); }, s => { s.hosts = []; },
    s => { s.race = () => { s.active = randomUUID(); }; }]) {
    const state = provider(); mutate(state);
    await assert.rejects(state.run('--promote'));
    assert.equal(state.posts, 0);
  }
});

test('a lost deployment response never triggers a second write or an automatic rollback', async () => {
  const state = provider(); state.dropAck = true;
  await assert.rejects(state.run('--promote'), /promotion unconfirmed/);
  assert.equal(state.posts, 1);
});
