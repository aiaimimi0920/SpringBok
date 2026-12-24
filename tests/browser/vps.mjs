import assert from 'node:assert/strict';
import { heartbeatFlags, heartbeatNode } from '../cloud/heartbeat-fixture.mjs';
import { serviceBrowser, ready } from './service-fixture.mjs';

const b = await serviceBrowser({ ...heartbeatFlags, ENABLE_VPS_DEPLOYMENTS: 'yes' });
const { page, f } = b;
try {
  const { roles: { execute: c } } = await heartbeatNode(f);
  const digests = ['1', '2'].map(s => 'sha256:' + s.repeat(64));
  const target = { project: 'production', service: 'gateway', repository: 'ghcr.io/example/app', specDigest: digests[0], digests };
  const poll = await f.call(`/node/v2/vps/execute/${c.ownerId}/${c.nodeId}/${c.enrollmentId}/poll`, {
    token: null, body: { protocolVersion: 2, target }, headers: { authorization: `Bearer ${c.token}` },
  });
  assert.equal(poll.status, 200, poll.text);
  page.setDefaultTimeout(8000);
  await ready(page); await page.locator('#service-vps').click();
  const region = page.locator(`[data-vps="${c.nodeId}"]`), click = name => region.getByRole('button', { name, exact: true }).click();
  await click('VPS 部署'); await region.getByLabel('操作', { exact: true }).selectOption('update');
  assert.ok(await region.getByText('预览任务').isDisabled());
  await region.getByLabel('当前镜像摘要').selectOption(digests[1]);
  await page.setViewportSize({ width: 375, height: 800 });
  const fits = () => region.evaluate(el => el.scrollWidth <= el.clientWidth + 1);
  assert.ok(await fits()); await click('预览任务'); await region.getByText('确认提交').waitFor();
  assert.ok(await fits()); assert.match(await region.innerText(), /可能短暂中断/);
  await page.keyboard.press('Enter'); await region.getByText('预览任务').waitFor();
  assert.equal(b.requests.filter(r => r.path.endsWith('/vps/submit')).length, 0);
  await click('预览任务'); await click('确认提交'); await region.getByText(/排队中/).waitFor();
  await click('撤回任务'); await region.getByText(/已撤回/).waitFor();
  assert.equal(b.requests.filter(r => r.path.endsWith('/vps/submit')).length, 1);
  assert.deepEqual(b.errors, []); console.log('VPS browser flow passed');
} finally { await b.close(); }
