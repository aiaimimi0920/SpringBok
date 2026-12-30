import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planFields } from '../cloud/vps-contract.mjs';
import { sha256 } from '../src/node-install/package.mjs';
import { vpsStep } from '../src/vps/bridge.mjs';

test('Linux VPS journal validates scope and digest, and retries lost acknowledgment without Docker replay', { skip: process.platform !== 'linux' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'springbok-vps-')), directory = join(root, 'ledger');
  const scope = { ownerId: 'a'.repeat(64), nodeId: randomUUID(), enrollmentId: randomUUID() };
  const expectedOrigin = 'https://springbok.example', image = 'sha256:' + '1'.repeat(64), token = 'f'.repeat(64);
  function write(name, obj) { const file = join(root, name); writeFileSync(file, JSON.stringify(obj), { mode: 0o600 }); return file; }
  const file = write('execute.json', { protocolVersion: 2, ...scope, origin: expectedOrigin, token, role: 'execute' });
  const policy = write('policy.json', { project: 'app', directory: root, composeFile: 'docker-compose.yml', digests: [image] });
  write('springbok.vps.json', { version: 1, service: 'app', repository: 'ghcr.io/example/app', dependencies: [], environment: {}, privateVariables: [] });
  write('docker-compose.yml', {});
  let polls = 0, invocations = 0, first;
  const requestId = randomUUID();
  async function fetcher(url, init) {
    assert.equal(init.headers.authorization, `Bearer ${token}`);
    const body = JSON.parse(init.body); assert.ok(!init.body.includes(root));
    if (url.endsWith('/poll')) {
      const fields = planFields(scope, { requestId, revision: 1, target: body.target, action: 'deploy', previous: null, image });
      const planDigest = ++polls === 1 ? image : `sha256:${sha256(JSON.stringify(fields))}`;
      return Response.json({ ...scope, result: { status: 'delivery', input: { ...fields, planDigest }, expiresAt: Date.now() + 900000 } });
    }
    assert.equal(body.outcome, 'rejected');
    if (!first) { first = body; throw new Error('lost ack'); }
    assert.deepEqual(body, first); return Response.json({ ...scope, result: { requestId, status: body.outcome } });
  }
  const run = () => vpsStep({ file, expectedOrigin, directory, policy, fetcher, invoke() { invocations++; throw new Error('local only'); } });
  await assert.rejects(run(), /invalid VPS/); assert.equal(invocations, 0);
  await assert.rejects(run(), /lost ack/); assert.equal(invocations, 1);
  assert.equal(await run(), 'rejected'); assert.equal(invocations, 1); assert.equal(polls, 2);
  const ledger = readFileSync(join(directory, 'ledger.json'), 'utf8'); assert.ok(!ledger.includes(token));
  assert.deepEqual(JSON.parse(ledger).events.map(e => e.kind), ['started', 'result', 'ack']);
});

test('Linux VPS compaction keeps replay fences and unknown resolution only probes under the lock', { skip: process.platform !== 'linux' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'springbok-vps-')), directory = join(root, 'ledger');
  const scope = { ownerId: 'a'.repeat(64), nodeId: randomUUID(), enrollmentId: randomUUID() };
  const expectedOrigin = 'https://springbok.example', image = 'sha256:' + '1'.repeat(64);
  function write(name, obj) { const path = join(root, name); writeFileSync(path, JSON.stringify(obj), { mode: 0o600 }); return path; }
  const file = write('execute.json', { protocolVersion: 2, ...scope, origin: expectedOrigin, token: 'f'.repeat(64), role: 'execute' });
  const policy = write('policy.json', { project: 'app', directory: root, composeFile: 'docker-compose.yml', digests: [image] });
  write('springbok.vps.json', { version: 1, service: 'app', repository: 'ghcr.io/example/app', dependencies: [], environment: {}, privateVariables: [] });
  write('docker-compose.yml', {});
  let revision = 0, first, replay = false, fail = false, changed = false, writes = 0, checks = 0, settled = false;
  async function fetcher(url, init) {
    const body = JSON.parse(init.body);
    const reply = result => Response.json({ ...scope, result });
    if (url.endsWith('/poll')) {
      const requestId = replay ? first : randomUUID(); first ??= requestId;
      const fields = planFields(scope, { requestId, revision: ++revision, target: body.target, action: 'deploy', previous: null, image });
      const planDigest = `sha256:${sha256(JSON.stringify(fields))}`;
      return reply({ status:'delivery', input: { ...fields, planDigest }, expiresAt: Date.now() + 900000 });
    }
    assert.ok(!init.body.includes('sensitive'));
    if (url.endsWith('/resolution')) {
      const { requestId, planDigest } = body;
      if (settled) return reply({ requestId, planDigest, status:'aborted' });
      if (body.revision === null) return reply({ requestId, planDigest, status:'inspect', revision: 7 });
      assert.equal(body.revision, 7); settled = true; throw new Error('lost resolution');
    }
    assert.equal(body.code, fail ? 'POSTCHECK_FAILED' : 'CONFIG_INVALID');
    return reply({ requestId:body.requestId, status:body.outcome });
  }
  function invoke(args) {
    if (!fail) throw new Error('sensitive');
    if (args[0] === 'pull' || args.includes('up')) { writes++; return ''; }
    if (args[0] === 'ps') { checks++; return changed ? 'bad-id' : ''; }
    return JSON.stringify({ name:'app', services:{ app:{ image:`ghcr.io/example/app@${image}`, healthcheck:{ test:['CMD','ok'] } } } });
  }
  const run = () => vpsStep({ file, expectedOrigin, directory, policy, fetcher, invoke });
  for (let i = 0; i < 101; i++) assert.equal(await run(), 'rejected');
  const ledger = () => JSON.parse(readFileSync(join(directory, 'ledger.json'))).events;
  assert.equal(ledger()[0].kind, 'archive'); assert.ok(ledger().length < 200);
  replay = true; await assert.rejects(run(), /invalid VPS/); replay = false;
  fail = true; assert.equal(await run(), 'unknown'); assert.equal(writes, 2);
  changed = true; await assert.rejects(run(), /invalid VPS/); assert.equal(settled, false);
  changed = false; await assert.rejects(run(), /lost resolution/);
  const prior = checks; assert.equal(await run(), 'aborted'); assert.equal(checks, prior);
  assert.equal(ledger().at(-1).kind, 'resolved'); assert.equal(writes, 2);
  writeFileSync(join(directory, `vps-${ledger()[0].requestId}.json`), '{}');
  await assert.rejects(run(), /invalid VPS/);
});
