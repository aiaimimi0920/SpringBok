import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { localTarget, executeCompose, baselineRestored, composeResult } from '../src/vps/compose.mjs';
import { vpsTransaction } from '../cloud/vps-store.mjs';

const [previous, image] = ['1', '2'].map(c => `sha256:${c.repeat(64)}`);
const profile = { version: 1, repository: 'ghcr.io/example/app', service: 'api', dependencies: ['db'],
  environment: { PUBLIC: 'false' }, privateVariables: ['TOKEN'] };
const policy = { directory: resolve('.'), project: 'vps', composeFile: 'docker-compose.local.yml', digests: [previous, image] };
const local = localTarget(policy, profile, 'compose');
const request = { requestId: randomUUID(), revision: 1, target: local.target, action: 'update', previous, image };
const id = 'a'.repeat(64);
function engine(options = {}) {
  const calls = [];
  let current = options.initial === undefined ? previous : options.initial, pulled = false;
  function invoke(args, directory, stdin) {
    assert.equal(directory, policy.directory); calls.push(args);
    switch (args[0]) {
      case 'ps': return args.at(-1).endsWith('=db') || current ? id : '';
      case 'container':
        if (args[3].includes('.Mounts')) return JSON.stringify([{ Destination: '/data', Type: 'volume', Name: options.volume ?? 'vps_data', RW: true }]);
        if (args[3].includes('PortBindings')) return JSON.stringify({ '4200/tcp': [{ HostIp: options.bind ?? '127.0.0.1', HostPort: '4200' }] });
        return `${current ?? previous} running ${options.unhealthy ? 'unhealthy' : 'healthy'}`;
      case 'image': return JSON.stringify([`${profile.repository}@${current}`]);
      case 'pull': pulled = true; if (options.drift) current = image; return '';
      case 'compose': {
        assert.deepEqual(args.slice(1, 7), ['-p', policy.project, '-f', policy.composeFile, '-f', '-']);
        const override = JSON.parse(stdin);
        assert.deepEqual(override, { services: { api: { image: `${profile.repository}@${options.expected ?? image}` } } });
        if (args[7] === 'up') {
          if (options.failUp) throw new Error('uncertain'); current = image; return '';
        }
        return JSON.stringify({ name: 'vps', volumes: { data: { name: 'vps_data' } }, services: { api: {
          image: override.services.api.image, environment: { PUBLIC: 'false', TOKEN: 'x'.repeat(24), DRIFT: pulled && !!options.envDrift },
          healthcheck: { test: ['CMD', 'probe'] }, depends_on: { db: {} }, volumes: [{ type: 'volume', source: 'data', target: '/data' }],
          ports: [{ host_ip: '127.0.0.1', published: '4200', target: 4200 }], ...options.config,
        } } });
      }
      default: throw new Error('unexpected Docker command');
    }
  }
  return { invoke, writes: () => calls.filter(a => a[0] === 'pull' || a.includes('up')) };
}
test('Compose deploy/update address only one service and verify is read-only', () => {
  for (const action of ['deploy', 'update', 'verify']) {
    const e = engine({ initial: { deploy: null, update: previous, verify: image }[action] });
    assert.equal(executeCompose(local, { ...request, action, previous: action === 'update' ? previous : null }, e.invoke), 'healthy');
    if (action === 'verify') assert.deepEqual(e.writes(), []);
    else {
      const [pull, up] = e.writes(); assert.deepEqual(pull, ['pull', '--quiet', `${profile.repository}@${image}`]);
      assert.deepEqual(up.slice(7), ['up', '-d', '--no-deps', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '180', 'api']);
    }
  }
});
test('Compose fails closed on wrong deployment, runtime, policy, credentials or config drift', () => {
  assert.throws(() => localTarget({ ...policy, composeFile: '../other.yml' }, profile, 'compose'));
  assert.throws(() => localTarget(policy, { ...profile, command: 'no' }, 'compose'));
  for (const options of [{ initial: null }, { initial: image }, { unhealthy: true }, { volume: 'other' }, { bind: '0.0.0.0' },
    ...[{ privileged: true }, { build: {} }, { environment: { PUBLIC: 'false', TOKEN: 'short' } }, { depends_on: {} },
      { ports: [{ host_ip: '0.0.0.0', published: '4200' }] }].map(config => ({ config }))]) {
    const e = engine(options); assert.equal(executeCompose(local, request, e.invoke), 'rejected'); assert.deepEqual(e.writes(), []);
  }
  for (const options of [{ drift: true }, { envDrift: true }]) {
    const e = engine(options); assert.equal(executeCompose(local, request, e.invoke), 'rejected'); assert.equal(e.writes().length, 1);
  }
  const e = engine(); assert.equal(executeCompose(local, request, e.invoke, undefined, 1), 'rejected');
  assert.equal(executeCompose(local, { ...request, action: 'deploy', previous: null }, e.invoke), 'rejected');
  assert.deepEqual(e.writes(), []); assert.equal(executeCompose(local, request, engine({ failUp: true }).invoke), 'unknown');
});
test('VPS baseline probes are read-only and distinguish original, wrong and missing services', () => {
  for (const initial of [previous, image, null]) {
    const e = engine({ initial, expected: previous });
    assert.equal(baselineRestored(local, request, e.invoke), initial === previous);
    assert.deepEqual(e.writes(), []);
    const install = engine({ initial });
    assert.equal(baselineRestored(local, { ...request, action: 'deploy', previous: null }, install.invoke), initial === null);
    assert.deepEqual(install.writes(), []);
  }
  assert.deepEqual(composeResult(local, request, engine({ failUp: true }).invoke), { outcome: 'unknown', code: 'COMPOSE_UNCONFIRMED' });
});
test('VPS queued jobs expire, claimed jobs fence late reports and cannot be retried', () => {
  let state;
  const sql = { exec(query, raw) { if (query.startsWith('INSERT')) state = raw; return { toArray: () => state ? [{ state }] : [] }; } };
  const scope = { ownerId: id, nodeId: randomUUID(), enrollmentId: randomUUID() };
  const run = (op, value, now) => vpsTransaction(sql, scope, op, value, now).result;
  const poll = { protocolVersion: 2, target: local.target }, input = { protocolVersion: 2, operation: 'vps-compose', ...scope, request, planDigest: image };
  run('poll', poll, 1); run('submit', input, 2);
  const snapshot = run('snapshot', null, 300002); assert.equal(snapshot.jobs[0].status, 'expired'); assert.deepEqual(snapshot.targets, []);
  run('poll', poll, 300003);
  const requestId = randomUUID(); run('submit', { ...input, request: { ...request, requestId, revision: snapshot.revision } }, 300004);
  const { expiresAt } = run('poll', poll, 300005);
  assert.equal(run('report', { protocolVersion: 2, requestId, planDigest: image, outcome: 'healthy', image }, expiresAt).status, 'unknown');
  assert.equal(run('poll', poll, expiresAt + 1).status, 'unknown');
});
