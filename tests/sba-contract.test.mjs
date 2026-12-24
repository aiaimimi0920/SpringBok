import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareVersions, validateManifest, validateRequest, validateResult } from '../src/sba/contract.mjs';

const manifest = () => ({ schemaVersion: 2, id: 'sample-app', name: 'Sample App', version: '1.2.0', entrypoint: 'springbok.ps1',
  runtime: { runner: 'windows-2025', powershell: '5.1', python: '3.12', node: '22' },
  actions: { deploy: { timeoutSeconds: 3600 }, update: { timeoutSeconds: 3600 }, verify: { timeoutSeconds: 120 } }, secrets: ['CLOUDFLARE_API_TOKEN'] });
const request = () => ({ schemaVersion: 2, taskId: 'sba-test-01', action: 'deploy', repository: 'example/sample', sourceSha: 'a'.repeat(40),
  applicationId: 'sample-app', applicationVersion: '1.2.0', environment: 'acceptance', configuration: {}, previous: null });
const result = () => ({ schemaVersion: 2, taskId: 'sba-test-01', action: 'deploy', sourceSha: 'a'.repeat(40), applicationVersion: '1.2.0', status: 'succeeded', checks: [{ id: 'application-ready', passed: true }] });

test('v2 explicit contract and request are copied without caller mutation', () => {
  const m = manifest(), r = request(), accepted = validateManifest(m), input = validateRequest(r, m);
  accepted.actions.deploy.timeoutSeconds = 1; input.configuration.changed = true;
  assert.equal(m.actions.deploy.timeoutSeconds, 3600); assert.deepEqual(r.configuration, {});
  assert.deepEqual(validateResult(result(), r), result());
});

test('v3 reports sequential stages without turning possible writes into safe retries', () => {
  const r = { ...request(), schemaVersion: 3 };
  const stages = [
    { id: 'runtime-build', status: 'succeeded', effects: 'NONE', durationMs: 10 },
    { id: 'edge-publish', status: 'succeeded', effects: 'COMMITTED', durationMs: 19 },
    { id: 'data-sync', status: 'unknown', effects: 'POSSIBLE', durationMs: 1 },
    { id: 'public-verify', status: 'skipped', effects: 'NONE', durationMs: 0 },
  ];
  const valid = { ...result(), schemaVersion: 3, status: 'unknown', errorCode: 'DATABASE_WRITE_UNKNOWN',
    diagnostics: { stages, durationMs: 30, failedStep: 'data-sync', category: 'WRITE_UNCONFIRMED',
      effects: 'POSSIBLE', retryable: false, recovery: 'RECONCILE_REQUIRED' } };
  assert.deepEqual(validateResult(valid, r), valid);
  assert.deepEqual(validateResult({ ...result(), schemaVersion: 3, diagnostics: { stages: stages.slice(0, 2) } }, r).diagnostics.stages, stages.slice(0, 2));
  assert.throws(() => validateResult({ ...valid, schemaVersion: 2 }, request()));
  for (const edit of [d => d.stages = [], d => d.stages = null, d => d.stages[0].id = 'data-sync',
    d => d.stages[0].id = 'raw text', d => d.stages[0].durationMs = 0.5, d => d.stages[0].message = 'secret',
    d => d.stages[0].effects = 'POSSIBLE', d => d.stages[3].status = 'succeeded', d => d.stages[3].effects = 'COMMITTED',
    d => d.stages[3].durationMs = 1, d => d.durationMs = 29, d => d.failedStep = 'wrong-stage',
    d => d.category = 'RAW_ERROR', d => delete d.category, d => d.effects = 'NONE', d => d.retryable = 'false',
    d => d.recovery = 'NEW_BUILD_REQUIRED', d => d.retryable = true]) {
    const x = structuredClone(valid); edit(x.diagnostics); assert.throws(() => validateResult(x, r));
  }
  const long = Array.from({ length: 33 }, (_, i) => ({ ...stages[0], id: `step-${i}` }));
  assert.throws(() => validateResult({ ...result(), schemaVersion: 3, diagnostics: { stages: long } }, r));
  for (const status of ['succeeded', 'failed', 'deployed-unverified']) assert.throws(() => validateResult({ ...valid, status }, r));
  const failure = { ...valid, status: 'failed', errorCode: 'FETCH_FAILED', diagnostics: { category: 'DEPENDENCY_FAILURE',
    failedStep: 'download', effects: 'NONE', retryable: true, recovery: 'RETRY_AFTER_REVIEW',
    stages: [{ ...stages[0], id: 'download', status: 'failed' }] } };
  assert.deepEqual(validateResult(failure, r), failure);
  failure.diagnostics.stages.unshift(stages[1]);
  assert.throws(() => validateResult(failure, r));
  failure.diagnostics.effects = 'COMMITTED';
  assert.throws(() => validateResult(failure, r));
});

test('legacy manifests, path escapes, shell text and unsupported runtimes fail closed', () => {
  for (const edit of [m => {m.schemaVersion = 1;}, m => {m.entrypoint = '../deploy.ps1';}, m => {m.entrypoint = 'C:\\deploy.ps1';},
    m => {m.entrypoint = 'deploy.ps1;whoami';}, m => {m.runtime.runner = 'self-hosted';}, m => {m.actions.deploy.command = 'anything';},
    m => {m.actions.update.timeoutSeconds = 0;}, m => {m.actions.verify.timeoutSeconds = 3601;},
    m => {m.secrets = ['GITHUB_TOKEN'];}, m => {m.secrets.push(m.secrets[0]);}, m => {m.actions.shell = {};}, m => {m.version = 'latest';}]) {
    const m = manifest(); edit(m); assert.throws(() => validateManifest(m));
  }
});

test('Linux runtime is an exact approved tuple, not independently selectable version fields', () => {
  const linux = { runner: 'ubuntu-24.04', powershell: '7.6.9', python: '3.12', node: '22' };
  assert.deepEqual(validateManifest({ ...manifest(), runtime: linux }).runtime, linux);
  for (const runtime of [{ ...linux, powershell: '5.1' }, { ...linux, runner: 'ubuntu-latest' },
    { ...linux, powershell: '7' }, { ...linux, python: '3.13' }, { ...linux, node: '24' },
    { ...manifest().runtime, powershell: linux.powershell }, { ...linux, command: 'pwsh' }]) {
    assert.throws(() => validateManifest({ ...manifest(), runtime }));
  }
});

test('updates use numeric stable versions and immutable different commit identities', () => {
  assert.equal(compareVersions('1.10.0', '1.2.0'), 1);
  for (const version of ['v1.2.0', '1.2', '01.2.0', '1.2.0-beta', '1.2.0+sha']) assert.throws(() => compareVersions(version, '1.2.0'));
  const r = {...request(), action: 'update', previous: {sourceSha: 'b'.repeat(40), applicationVersion: '1.1.0'}};
  assert.deepEqual(validateRequest(r, manifest()), r);
  for (const edit of [x => {x.previous.applicationVersion = '1.2.0';}, x => {x.previous.applicationVersion = '2.0.0';},
    x => {x.sourceSha = x.previous.sourceSha;}, x => {x.sourceSha = 'main';}, x => {x.applicationId = 'other-app';},
    x => {x.repository = 'https://github.com/example/sample';}, x => {x.action = 'migrate';}]) {
    const x = structuredClone(r); edit(x); assert.throws(() => validateRequest(x, manifest()));
  }
});

test('secret declarations cannot overwrite runtime or inject tool configuration', () => {
  for (const name of ['PATH', 'SYSTEMROOT', 'TEMP', 'HOME', 'CI', 'NODE_OPTIONS', 'GIT_CONFIG_COUNT',
    'GIT_SSH_COMMAND', 'PYTHONPATH', 'PSMODULEPATH', 'BASH_ENV', 'NPM_CONFIG_USERCONFIG']) {
    assert.throws(() => validateManifest({ ...manifest(), secrets: [name] }), name);
  }
});

test('verification is bound to the exact currently selected deployed release', () => {
  const r = {...request(), action: 'verify', previous: {sourceSha: 'a'.repeat(40), applicationVersion: '1.2.0'}};
  assert.deepEqual(validateRequest(r, manifest()), r);
  r.previous.sourceSha = 'b'.repeat(40); assert.throws(() => validateRequest(r, manifest()));
});

test('results reject replay across tasks, false success, arbitrary output and unbounded errors', () => {
  for (const edit of [x => {x.taskId = 'other-task';}, x => {x.sourceSha = 'b'.repeat(40);}, x => {x.action = 'update';},
    x => {x.checks = [];}, x => {x.checks[0].passed = false;}, x => {x.checks.push(x.checks[0]);},
    x => {x.stdout = 'credential';}, x => {x.errorCode = 'secret value';}, x => {x.status = 'accepted';}]) {
    const x = result(); edit(x); assert.throws(() => validateResult(x, request()));
  }
  for (const status of ['failed', 'unknown', 'deployed-unverified']) {
    assert.equal(validateResult({...result(), status, checks: []}, request()).status, status);
  }
});

test('structured secret-free diagnostics and check durations validate strictly and reject free-form text', () => {
  const valid = {
    ...result(),
    status: 'failed',
    errorCode: 'CLOUDFLARE_D1_MIGRATION_FAILED',
    checks: [{ id: 'schema-applied', passed: false, durationMs: 420 }],
    diagnostics: { failedStep: 'd1-migrate', providerStatus: 429, providerCode: 10000, durationMs: 1250 },
  };
  assert.deepEqual(validateResult(valid, request()), valid);
  assert.equal(validateResult({ ...valid, diagnostics: { providerCode: 'RATE_LIMITED' } }, request()).diagnostics.providerCode, 'RATE_LIMITED');
  for (const bad of [
    { ...valid, checks: [{ id: 'schema-applied', passed: false, durationMs: -1 }] },
    { ...valid, checks: [{ id: 'schema-applied', passed: false, durationMs: 3600001 }] },
    { ...valid, checks: [{ id: 'schema-applied', passed: false, message: 'raw error' }] },
    { ...valid, diagnostics: {} },
    { ...valid, diagnostics: { failedStep: 'Bearer secret-token' } },
    { ...valid, diagnostics: { providerStatus: 200, extra: 'leak' } },
    { ...valid, diagnostics: { providerStatus: 99 } },
    { ...valid, diagnostics: { providerCode: 'raw upstream message' } },
    { ...valid, diagnostics: { durationMs: -5 } },
  ]) {
    assert.throws(() => validateResult(bad, request()));
  }
});
