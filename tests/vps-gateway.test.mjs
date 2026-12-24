import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { localTarget, validateConfig } from '../src/vps/compose.mjs';

// Optional cross-checkout test. Never run Compose in the real deployment directory or read its .env.
const source = process.env.GATEWAY_DEPLOY_DIR;
for (const composeFile of ['docker-compose.yml', 'docker-compose.local.yml']) {
  test(`Gateway private Compose contract: ${composeFile}`, { skip: !source }, () => {
    const directory = mkdtempSync(join(tmpdir(), 'springbok-gateway-'));
    const profile = JSON.parse(readFileSync(join(source, 'springbok.vps.json'), 'utf8'));
    const template = readFileSync(join(source, composeFile)), digest = 'sha256:' + '1'.repeat(64);
    const local = localTarget({ directory, composeFile, project: 'gatewaytest', digests: [digest] }, profile, template);
    const image = `${profile.repository}@${digest}`;
    writeFileSync(join(directory, composeFile), template);
    writeFileSync(join(directory, '.env'), `GATEWAY_BIND_HOST=127.0.0.1\nGATEWAY_MANAGEMENT_TOKEN=${randomUUID()}\n`);
    const render = spawnSync('docker', ['compose', '-p', local.target.project, '-f', composeFile, '-f', '-', 'config', '--format', 'json'], {
      cwd: directory, input: JSON.stringify({ services: { gateway: { image } } }), timeout: 30000, encoding: 'utf8',
      env: Object.fromEntries(['PATH', 'HOME', 'SystemRoot', 'USERPROFILE', 'ProgramFiles', 'ProgramData',
        'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'PATHEXT'].map(key => [key, process.env[key]])),
    });
    assert.equal(render.status, 0, render.error?.message ?? 'isolated Compose config failed');
    const config = JSON.parse(render.stdout); validateConfig(config, local, image);
    const service = config.services.gateway;
    assert.equal(service.volumes.find(v => v.target === '/data').type, composeFile.includes('local') ? 'bind' : 'volume');
    assert.equal(service.ports[0].host_ip, '127.0.0.1');
    assert.equal(service.ports[0].target, 4200);
    assert.ok(!JSON.stringify(local.target).includes(service.environment.GATEWAY_MANAGEMENT_TOKEN));
    service.environment.GATEWAY_CONSOLE_REMOTE_ACCESS = 'true';
    assert.throws(() => validateConfig(config, local, image));
  });
}
