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
