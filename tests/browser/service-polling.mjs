import assert from 'node:assert/strict';
import { serviceBrowser, ready, setServicePageHidden } from './service-fixture.mjs';

// Actual page, synthetic instance reads. No provider dispatch or deployment writes.
const suite = await serviceBrowser(), { page, auth, requests, state, errors } = suite;
const entries = ['complete', 'active'].map((id, index) => ({ id, taskId: id, createdAt: Date.now() + index }));
let activeStatus = 'running', verification = null, failActiveRead = false, failIndex = false;
auth.intercept = async route => {
  const request = route.request(), path = new URL(request.url()).pathname;
  if (path === '/api/admin/deployments/services') {
    if (failIndex) { await route.fulfill({ status: 503, json: { error: 'synthetic-index-failure' } }); return true; }
    await route.fulfill({ json: { services: entries } }); return true;
  }
  if (path.endsWith('/service-state')) {
    const { instanceId } = request.postDataJSON();
    if (instanceId === 'active' && failActiveRead) { await route.fulfill({ status: 503, json: { error: 'synthetic-unavailable' } }); return true; }
    const status = instanceId === 'active' ? activeStatus : 'succeeded';
    const instance = { id: instanceId, action: 'deploy', environment: 'test', application: { name: instanceId, version: '1.0.0', sourceSha: 'a'.repeat(40), repository: 'owner/repo' } };
    const capabilities = Object.fromEntries(['canUpdate', 'canPreview', 'canDelete', 'canRetire', 'canReconcileDeletion', 'canResume', 'canRestart', 'canVerify', 'canRepair', 'canObserve', 'canInspect'].map(key => [key, true]));
    await route.fulfill({ json: { status, taskId: instanceId, instance, ...capabilities,
      lane: status === 'running' ? { status: 'held', taskIds: [instanceId] } : { status: 'not-held', taskIds: [] },
      job: { status, request: { applicationVersion: '1.0.0', sourceSha: 'a'.repeat(40) }, result: { checks: [{ id: 'historical-result', passed: true }] } },
      ...(instanceId === 'active' && verification ? { verification } : {}) } }); return true;
  }
  return false;
};
const count = (path, id) => requests.filter(row => row.path === '/api/admin/deployments/' + path && (!id || row.body?.instanceId === id)).length;
const nextStateRead = id => page.waitForResponse(response => response.url().endsWith('/service-state') && response.request().postDataJSON().instanceId === id);
async function tickActive() {
  // The card can already show the old status while the previous read is finishing.
  await page.waitForLoadState('networkidle');
  await Promise.all([nextStateRead('active'), page.clock.runFor(5100)]);
}
try {
  await page.clock.install();
  await ready(page);
  await page.waitForFunction(() => document.querySelectorAll('.service-status').length === 2 && !document.querySelector('#service-list').textContent.includes('正在读取'));
  assert.equal(count('services'), 1);
  assert.equal(count('service-state', 'complete'), 1);
  assert.equal(count('service-state', 'active'), 1);
  const filter = key => page.locator(`#service-inbox [data-filter="${key}"]`);
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await filter('attention').textContent(), '待处理 1');
  await filter('held').focus(); await page.keyboard.press('Enter');
  assert.equal(await filter('held').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#service-list > li').count(), 1);
  assert.equal(count('service-state'), 2, 'filtering is local');
  await tickActive();
  await page.waitForFunction(() => document.querySelector('#service-list').textContent.includes('部署中'));
  assert.equal(count('services'), 1, 'timer must not reload the instance index');
  assert.equal(count('service-state', 'complete'), 1, 'terminal instances must not be polled');
  assert.equal(count('service-state', 'active'), 2);
  activeStatus = 'succeeded'; verification = { status: 'dispatching', taskId: 'verification', createdAt: Date.now() };
  await tickActive();
  await page.getByText('暂无匹配任务', { exact: true }).waitFor();
  assert.equal(await filter('held').textContent(), '占用通道 0');
  assert.equal(await filter('verify').textContent(), '待验证 1');
  await filter('all').click(); await page.setViewportSize({width:1440,height:1000});
  await page.getByText('验证中', { exact: true }).waitFor();
  const beforeHidden = count('service-state');
  await setServicePageHidden(page, true);
  await page.clock.runFor(10000);
  assert.equal(count('service-state'), beforeHidden);
  await Promise.all([
    nextStateRead('complete'), nextStateRead('active'),
    setServicePageHidden(page, false),
  ]);
  assert.equal(count('services'), 2, 'visibility recovery must refresh the full index');
  assert.equal(count('service-state', 'complete'), 2);
  await page.locator('#service-add').click();
  await page.locator('#service-dialog[open]').waitFor();
  const beforeDialog = [count('services'), count('service-state')];
  await setServicePageHidden(page, true); await page.clock.runFor(10000);
  await setServicePageHidden(page, false);
  await setServicePageHidden(page, true); await setServicePageHidden(page, false);
  await page.clock.runFor(6000);
  assert.deepEqual([count('services'), count('service-state')], beforeDialog, 'resume must not interrupt the open editor');
  await Promise.all([
    nextStateRead('complete'), nextStateRead('active'),
    page.locator('#service-close').click(),
  ]);
  assert.equal(count('services'), beforeDialog[0] + 1, 'repeated foreground transitions coalesce into one full read on close');
  const active = page.locator('[data-instance-id="active"]'), row = active.locator('.service-row');
  verification = { ...verification, status: 'dispatch-unknown' };
  await tickActive();
  await row.getByText('验证派发未确认', { exact: true }).waitFor();
  assert.equal(await filter('uncertain').textContent(), '未确认 1');
  assert.equal(await filter('attention').textContent(), '待处理 1', 'do not double count');
  assert.equal(await row.locator('.service-status').textContent(), '部署成功');
  verification = { ...verification, status: 'running' };
  await tickActive();
  await row.getByText('验证中', { exact: true }).waitFor();
  verification = { ...verification, status: 'failed' };
  await tickActive();
  const failed = row.getByText('验证失败', { exact: true });
  await failed.waitFor();
  assert.equal(await filter('failed').textContent(), '失败 1');
  assert.equal(await failed.getAttribute('data-tone'), 'error');
  assert.equal(await row.locator('.service-status').textContent(), '部署成功');
  assert.equal(await active.locator('.service-details').getByText('未通过', { exact: true }).count(), 1);
  const stopped = count('service-state');
  await page.clock.runFor(15000);
  assert.equal(count('service-state'), stopped, 'a failed verification must stop polling');
  assert.equal(count('services'), beforeDialog[0] + 1);
  activeStatus = 'deployed-unverified';
  verification = { status: 'succeeded', taskId: 'another-verification', createdAt: Date.now() };
  await Promise.all([nextStateRead('complete'), nextStateRead('active'), page.evaluate(() => dispatchEvent(new Event('visibilitychange')))]);
  await row.getByText('可用性已验证', { exact: true }).waitFor();
  assert.equal(await filter('attention').textContent(), '待处理 0');
  assert.equal(await row.locator('.service-status').textContent(), '已部署，待验收');
  assert.equal(await row.locator('.service-status').getAttribute('data-tone'), 'warning');
  const terminal = count('service-state');
  await page.clock.runFor(15000);
  assert.equal(count('service-state'), terminal, 'all terminal states must stop polling');
  assert.equal(count('services'), beforeDialog[0] + 2);
  for (const label of ['核对现场版本', '恢复核对']) assert.equal(await active.getByRole('button', { name: label, exact: true }).isEnabled(), true);
  assert.equal(await active.getByRole('button', { name: '验证可用性', exact: true }).isEnabled(), true);
  assert.equal(await active.getByRole('button', { name: '退役登记', exact: true }).isEnabled(), true);
  failActiveRead = true;
  await page.evaluate(() => dispatchEvent(new Event('visibilitychange')));
  await active.locator('.service-status').filter({ hasText: '读取失败' }).waitFor();
  await filter('uncertain').click();
  assert.equal(await page.locator('#service-list > li').count(), 1);
  assert.equal(await filter('recovery').textContent(), '恢复候选 0');
  assert.equal(await active.locator('.service-status').getAttribute('data-tone'), 'error');
  assert.equal(await active.getByText('可用性已验证', { exact: true }).count(), 0, 'a historical successful verification must not mask an unavailable read');
  for (const label of ['升级', '预升级测试', '删除']) assert.equal(await active.getByRole('button', { name: label, exact: true }).isDisabled(), true);
  for (const label of ['验证可用性', '退役登记', '核对删除结果', '继续部署', '重新派发', '修复', '核对现场版本', '恢复核对']) assert.equal(await active.getByRole('button', { name: label, exact: true }).count(), 0);
  await active.getByRole('button', { name: '详情', exact: true }).click();
  await active.getByText('上次部署结果', { exact: true }).waitFor();
  await active.getByText('上次可用性验证', { exact: true }).waitFor();
  await active.getByText('验证回执', { exact: true }).click();
  assert.match(await active.textContent(), /verification/);
  await active.getByText('最近回执', { exact: true }).click();
  assert.match(await active.textContent(), /historical-result/);
  failActiveRead = false;
  await Promise.all([nextStateRead('active'), page.getByRole('button', {name:'刷新状态',exact:true}).click()]);
  await page.getByText('暂无匹配任务', {exact:true}).waitFor();
  failIndex = true;
  await page.getByRole('button', {name:'刷新状态',exact:true}).click();
  await filter('uncertain').filter({hasText:'未确认 2'}).waitFor();
  assert.equal(await page.locator('#service-list').getByRole('button', {name:'验证可用性'}).count(), 0);
  auth.token = 'invalid'; failIndex = false; auth.intercept = null;
  await page.getByRole('button', {name:'刷新状态',exact:true}).click();
  await page.locator('#service-inbox').waitFor({state:'hidden'});
  assert.equal(await page.locator('#service-list > li').count(), 0);
  assert.equal(state.dispatches, 0);
  assert.deepEqual(errors, []);
  console.log('PASS active-only polling: terminal exclusion, hidden/resume, deferred dialog refresh, terminal stop, stale capability rejection and preserved receipts, zero dispatches');
} finally { await suite.close(); }
