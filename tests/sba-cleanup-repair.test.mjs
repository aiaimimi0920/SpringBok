import test from 'node:test';
import assert from 'node:assert/strict';
import { validateManifest, validateRequest, validateResult } from '../src/sba/contract.mjs';
import { previewManifest, previewRequest } from './sba-preview-fixture.mjs';
import { repairCleanupContext } from '../src/sba/cleanup-repair.mjs';
import { repairCleanupProgress } from '../src/sba/cleanup-progress.mjs';
import { confirmedVersion } from '../public/cloud-admin/service-model.mjs';

const manifest = () => ({ ...previewManifest(), version: '3.0.0', actions: { ...previewManifest().actions, repair: { timeoutSeconds: 300 } },
  repairs: [{ id: 'cleanup-copy', name: '清理测试副本', fromErrorCodes: ['SHARED_OR_UNVERIFIED'], fromActions: ['destroy-preview', 'repair'], secretNames: [] }] });
const request = () => {
  const parent = previewRequest();
  return { ...parent, action: 'repair', taskId: 'dc-' + '3'.repeat(32), sourceSha: 'c'.repeat(40), applicationVersion: '3.0.0',
    previous: { sourceSha: parent.sourceSha, applicationVersion: parent.applicationVersion }, context: {
      repairId: 'cleanup-copy', parentTaskId: 'dc-' + '4'.repeat(32), parentRunId: 42, requestDigest: 'd'.repeat(64), resultDigest: 'e'.repeat(64),
      errorCode: 'SHARED_OR_UNVERIFIED', cleanup: { sourceSha: parent.sourceSha, applicationVersion: parent.applicationVersion,
        context: { instanceId: parent.taskId, previewTaskId: parent.taskId, resultDigest: 'f'.repeat(64), resources: parent.context.resources } } } };
};
const result = () => {
  const r = request(); return { schemaVersion: 3, taskId: r.taskId, action: r.action, sourceSha: r.sourceSha, applicationVersion: r.applicationVersion,
    status: 'succeeded', checks: [{ id: 'repair-completed', passed: true }], lifecycle: {
      resources: r.context.cleanup.context.resources.map(row => ({ key: row.key, status: 'removed' })) } };
};
const partialRequest = () => {
  const r = request();
  const parent = { schemaVersion: 3, taskId: r.context.parentTaskId, action: 'destroy-preview',
    ...r.previous, status: 'unknown', checks: ['preview-authority-verified', 'preview-ingress-stopped'].map(id => ({ id, passed: true })),
    errorCode: r.context.errorCode, lifecycle: { resources: r.context.cleanup.context.resources.map(row => ({ key: row.key, status: 'unknown' })) } };
  r.context.cleanupProgress = { consumedTaskId: r.context.parentTaskId, permitAt: 1793923200000, journalTaskId: null, parentResult: parent };
  return r;
};

test('cleanup repair has a distinct removed lifecycle and never claims candidate code was deployed', () => {
  assert.deepEqual(validateManifest(manifest()), manifest()); assert.deepEqual(validateRequest(request(), manifest()), request());
  assert.deepEqual(validateResult(result(), request()), result());
  assert.equal(confirmedVersion({ status: 'deleted', job: { status: 'succeeded', request: request() } }), null);
  assert.deepEqual(repairCleanupContext(request()), request().context.cleanup);
});

test('cleanup context and declarations reject mixed scopes, unknown baselines and fabricated identities', () => {
  for (const mutate of [r => delete r.context.cleanup, r => r.context.cleanup.sourceSha = r.sourceSha,
    r => r.context.cleanup.applicationVersion = '9.0.0', r => r.context.cleanup.context.previewTaskId = r.context.parentTaskId,
    r => r.context.cleanup.context.instanceId = r.taskId, r => r.context.cleanup.context.instanceId = r.context.parentTaskId,
    r => r.context.cleanup.context.extra = true,
    r => r.context.preview = {}, r => r.context.previewBaseline = {}]) {
    const value = request(); mutate(value); assert.throws(() => validateRequest(value, manifest()));
  }
  for (const actions of [['destroy-preview', 'preview'], ['destroy-preview', 'deploy']]) {
    const value = manifest(); value.repairs[0].fromActions = actions; assert.throws(() => validateManifest(value));
  }
});

test('cleanup repair success requires full removal evidence and repair check, never readiness fiction', () => {
  for (const mutate of [r => delete r.lifecycle, r => r.lifecycle.resources[0].status = 'created',
    r => r.lifecycle.resources[0].status = 'unknown', r => r.lifecycle.urls = [], r => r.checks = [],
    r => r.status = 'deployed-unverified']) {
    const value = result(); mutate(value); assert.throws(() => validateResult(value, request()));
  }
});

test('partial cleanup recovery is an explicit cleanup-only declaration with bounded parent evidence', () => {
  const m = manifest(); m.repairs[0].resumeCleanup = true;
  assert.deepEqual(validateManifest(m), m);
  for (const mutate of [r => r.resumeCleanup = false, r => r.resumeCleanup = 'true',
    r => delete r.fromActions, r => r.fromActions = ['repair']]) {
    const invalid = structuredClone(m); mutate(invalid.repairs[0]); assert.throws(() => validateManifest(invalid));
  }
  const r = partialRequest();
  assert.deepEqual(validateRequest(r, m), r);
  assert.throws(() => validateRequest(r, manifest()));
  for (const mutate of [v => v.permitAt = 0, v => v.consumedTaskId = r.taskId,
    v => v.journalTaskId = r.taskId, v => v.parentResult.taskId = r.taskId,
    v => v.parentResult.lifecycle.resources.pop(), v => v.extra = true]) {
    const invalid = structuredClone(r); mutate(invalid.context.cleanupProgress); assert.throws(() => validateRequest(invalid, m));
  }
});

test('partial cleanup preserves valid optional parent result evidence and rejects invalid result fields', () => {
  const m = manifest(); m.repairs[0].resumeCleanup = true;
  const r = partialRequest(), parent = r.context.cleanupProgress.parentResult;
  parent.checks[0].durationMs = 123;
  parent.diagnostics = { failedStep: 'cleanup-storage', providerStatus: 503, providerCode: 'PROVIDER_UNAVAILABLE', durationMs: 456 };
  const parentRequest = { ...r, ...r.previous, taskId: parent.taskId, action: 'destroy-preview',
    previous: r.previous, context: r.context.cleanup.context };
  assert.deepEqual(validateResult(parent, parentRequest), parent);
  const progress = repairCleanupProgress({ request: parentRequest, status: parent.status, result: parent, permitAt: r.context.cleanupProgress.permitAt });
  assert.deepEqual(progress, r.context.cleanupProgress);
  assert.notEqual(progress.parentResult, parent);
  assert.deepEqual(validateRequest(r, m), r);
  for (const mutate of [v => v.extra = true, v => v.checks[0].extra = true,
    v => v.checks.push(structuredClone(v.checks[0])), v => v.checks[0].durationMs = -1,
    v => v.checks = Array.from({ length: 31 }, (_, index) => ({ id: 'check-' + index, passed: true })),
    v => v.checks[0].durationMs = 3600001, v => v.diagnostics = {},
    v => v.diagnostics.extra = true, v => v.diagnostics.providerStatus = 600,
    v => v.diagnostics.providerCode = 'invalid-code', v => v.diagnostics.durationMs = 0.5,
    v => v.sourceSha = r.sourceSha, v => v.applicationVersion = r.applicationVersion,
    v => v.schemaVersion = 2, v => delete v.errorCode, v => v.lifecycle.resources[0].status = 'created']) {
    const invalid = structuredClone(r); mutate(invalid.context.cleanupProgress.parentResult);
    assert.throws(() => validateRequest(invalid, m));
  }
  const bounded = partialRequest();
  bounded.context.cleanup.context.resources = Array.from({ length: 20 }, (_, index) => ({
    key: ('resource-' + index).padEnd(80, 'k'), kind: 'domain', accountId: 'a'.repeat(32), name: 'n'.repeat(256),
    remoteId: `https://${String(index).padStart(2, '0') + 'a'.repeat(58)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.invalid`,
  }));
  bounded.context.cleanupProgress.parentResult.lifecycle.resources = bounded.context.cleanup.context.resources.map(row => ({ key: row.key, status: 'unknown' }));
  assert.deepEqual(validateRequest(bounded, m), bounded);
  bounded.configuration = { payload: 'x'.repeat(32700) };
  assert.ok(new TextEncoder().encode(JSON.stringify(bounded)).length > 49152);
  assert.throws(() => validateRequest(bounded, m), 'optional parent evidence must not bypass the complete request byte limit');
});

test('chained partial cleanup validates the immediate repair parent while retaining its original authority', () => {
  const first = partialRequest(), parent = result();
  parent.status = 'unknown'; parent.errorCode = first.context.errorCode;
  parent.checks = [{ id: 'cleanup-resume-claim-persisted', passed: true, durationMs: 42 }];
  parent.diagnostics = { failedStep: 'cleanup-storage', providerStatus: 503 };
  parent.lifecycle.resources.forEach(row => row.status = 'unknown');
  assert.deepEqual(validateResult(parent, first), parent);
  const next = structuredClone(first);
  next.taskId = 'dc-' + '5'.repeat(32); next.sourceSha = 'f'.repeat(40); next.applicationVersion = '4.0.0';
  next.previous = { sourceSha: first.sourceSha, applicationVersion: first.applicationVersion };
  next.context.parentTaskId = first.taskId;
  next.context.cleanupProgress = repairCleanupProgress({ request: first, result: parent, status: parent.status });
  assert.equal(next.context.cleanupProgress.consumedTaskId, first.context.cleanupProgress.consumedTaskId);
  assert.equal(next.context.cleanupProgress.permitAt, first.context.cleanupProgress.permitAt);
  assert.equal(next.context.cleanupProgress.journalTaskId, first.taskId);
  const m = manifest(); m.version = next.applicationVersion; m.repairs[0].resumeCleanup = true;
  assert.deepEqual(validateRequest(next, m), next);
  for (const mutate of [v => v.action = 'deploy', v => v.status = 'deployed-unverified',
    v => v.taskId = first.context.parentTaskId, v => v.sourceSha = first.previous.sourceSha,
    v => v.applicationVersion = first.previous.applicationVersion, v => v.diagnostics.failedStep = 'bad step',
    v => v.lifecycle.resources.pop(), v => v.lifecycle.urls = []]) {
    const invalid = structuredClone(next); mutate(invalid.context.cleanupProgress.parentResult);
    assert.throws(() => validateRequest(invalid, m));
  }
});
