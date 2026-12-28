import test from 'node:test';
import assert from 'node:assert/strict';
import { activeJob, attentionGroups, boundResources, resourceMetrics, confirmedVersion, newerVersion, statusText, serviceRequestError, unavailableService, verificationStatus } from '../public/cloud-admin/service-model.mjs';
test('inbox separates lane ownership, possible recovery, parent receipt and independent verification', () => {
  const held = { status: 'held', taskIds: ['task'] }, verified = { status: 'succeeded' };
  const parent = { job: { status: 'deployed-unverified' } };
  assert.deepEqual(attentionGroups({ status: 'preparation-unconfirmed', canResume: true }), ['uncertain', 'recovery']);
  assert.deepEqual(attentionGroups({ status: 'dispatched', canRestart: true, lane: held }), ['held', 'recovery']);
  assert.deepEqual(attentionGroups({ job: { status: 'running' }, lane: {status: 'unknown'} }), ['uncertain']);
  assert.deepEqual(attentionGroups({ status: 'unknown', lane: held, verification: verified }), ['uncertain', 'held']);
  assert.deepEqual(attentionGroups({ status: 'failed', canRepair: true }), ['recovery', 'failed']);
  assert.deepEqual(attentionGroups({ ...parent, status: 'delete-unknown', deletion: {}, canReconcileDeletion: true }), ['uncertain', 'recovery']);
  assert.deepEqual(attentionGroups(parent), ['verify']);
  assert.deepEqual(attentionGroups({ ...parent, verification: verified }), []);
  assert.deepEqual(attentionGroups({ ...parent, verification: { status: 'failed' } }), ['verify', 'failed']);
  assert.deepEqual(attentionGroups({ job: verified, verification: { status: 'dispatch-unknown' } }), ['uncertain', 'verify']);
  assert.deepEqual(attentionGroups(unavailableService({ ...parent, lane: held, canRestart: true })), ['uncertain']);
  for (const status of ['deleted', 'retired', 'superseded', 'loading']) assert.deepEqual(attentionGroups({ ...parent, status, lane: held }), []);
});
test('verification labels and polling distinguish uncertain dispatch from uncertain result', () => {
  for (const status of ['dispatching', 'dispatched', 'running', 'dispatch-unknown']) assert.equal(activeJob(status), true);
  for (const status of ['succeeded', 'failed', 'unknown', 'unrecognized', undefined]) assert.equal(activeJob(status), false);
  assert.equal(verificationStatus('dispatch-unknown').label, '验证派发未确认');
  assert.equal(verificationStatus('failed').detail, '未通过');
  for (const status of ['unknown', 'unrecognized', undefined]) assert.deepEqual(verificationStatus(status), { label: '验证结果未确认', detail: '未确认', tone: 'warning' });
});
test('a failed read keeps prior evidence without retaining action grants or test links', () => {
  const source = { canObserve: true, canInspect: true, canDeletePreview: true, testUrls: ['https://preview.example'], job: {status:'unknown'}, verification: { status:'succeeded' } };
  assert.deepEqual(unavailableService(source), { ...source, status:'unavailable', canObserve:false, canInspect:false, canDeletePreview:false, testUrls:[] });
  assert.equal(source.canObserve, true);
});
test('only a matching, bounded lane conflict can restore an unsubmitted ticket', () => {
  const taskId = 'dc-' + '1'.repeat(32), blocker = 'dc-' + '2'.repeat(32);
  const body = { error: 'account-lane-busy', taskId, reservation: 'not-attempted', blockingTaskIds: [blocker] };
  const parse = (data, route = 'submit', status = 409) => serviceRequestError(status, '/api/admin/deployments/' + route, taskId, data);
  assert.equal(parse(body).reservation, 'not-attempted');
  assert.match(parse({ ...body, reservation: 'recorded' }, 'resume-plan').message, /已登记/);
  for (const invalid of [{ error: body.error }, { ...body, taskId: blocker }, { ...body, reservation: 'other' },
    ...[[taskId], [blocker, blocker], ['unsafe'], null, [1, 2, 3, 4, 5].map(n => 'dc-' + String(n + 2).repeat(32))].map(blockingTaskIds => ({ ...body, blockingTaskIds }))]) {
    assert.equal(parse(invalid).reservation, undefined);
    assert.doesNotMatch(parse(invalid).message, /未登记|unsafe/);
  }
  for (const route of ['resume-plan', 'resume-submit', 'state']) assert.equal(parse(body, route).reservation, undefined);
  assert.equal(parse(body, 'submit', 503).reservation, undefined);
});
test('service usage projects only bound unique resources, not account totals or allowances; missing remains unknown', () => {
  const instance = { connections: { cloudflare: { id: 'connection' } }, resources: { a: { kind: 'd1', name: 'db', remoteId: 'db' }, b: { kind: 'd1', name: 'db', remoteId: 'db' } }, targets: [{ kind: 'worker', value: 'worker' }] };
  assert.equal(boundResources(instance).length, 2);
  const usage = new Map([['connection/d1', { metrics: [{ id: 'storage', label: '存储', unit: 'bytes', periodLabel: '今日', allowance: { value: 5000000000 } }], samples: { db: { storage: { value: 1000000, complete: true } }, other: { storage: { value: 9000000, complete: true } } } }]]);
  assert.equal(resourceMetrics(instance, boundResources(instance)[0], usage)[0].text, '1 MB'); assert.equal(resourceMetrics(instance, boundResources(instance)[1], usage)[0].text, '—');
  assert.equal(Object.hasOwn(resourceMetrics(instance, boundResources(instance)[0], usage)[0], 'allowance'), false);
});
test('failed update keeps last confirmed version; unverified is never labeled business success', () => {
  assert.deepEqual(confirmedVersion({ job: { status: 'failed' }, instance: { previous: { sourceSha: 'old', applicationVersion: '1.0.0' } } }), { version: '1.0.0', sourceSha: 'old' });
  assert.equal(confirmedVersion({ job: { status: 'running' } }), null); assert.equal(statusText('deployed-unverified'), '已部署，待验证'); assert.equal(statusText('unknown'), '结果未确认');
  assert.equal(newerVersion('1.10.0','1.2.0'),true); for(const version of ['1.2.0','1.1.9','1.3.0-beta','01.3.0'])assert.equal(newerVersion(version,'1.2.0'),false);
});
test('identical resource names and IDs in different accounts use separate usage sources', () => {
  const instance={connections:{cloudflare:{id:'runtime'}},resources:{a:{kind:'r2',remoteId:'same',name:'same',accountId:'a',connectionId:'runtime'},b:{kind:'r2',remoteId:'same',name:'same',accountId:'b',connectionId:'storage'}}};
  const bound=boundResources(instance);assert.equal(bound.length,2);
  const usage=new Map([['storage/r2',{metrics:[{id:'storage',unit:'bytes'}],samples:{same:{storage:{value:2000000,complete:true}}}}]]);
  assert.equal(resourceMetrics(instance,bound[0],usage)[0].text,'—');assert.equal(resourceMetrics(instance,bound[1],usage)[0].text,'2 MB');
});
test('repair and recovery never promote their failed parent to a confirmed version',()=>{
  for (const action of ['repair', 'recover']) {
    const instance={action,previous:{sourceSha:'old',applicationVersion:'1.0.0'}};
    for(const status of ['running','unknown','failed'])assert.equal(confirmedVersion({instance,job:{status}}),null);
    assert.deepEqual(confirmedVersion({instance,job:{status:'succeeded',request:{sourceSha:'new',applicationVersion:'2.0.0'}}}),{version:'2.0.0',sourceSha:'new'});
  }
});
