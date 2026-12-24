import assert from 'node:assert/strict';
import { heartbeatFlags, heartbeatNode } from '../cloud/heartbeat-fixture.mjs';
import { serviceBrowser, ready } from './service-fixture.mjs';
import { accountFixture, iap } from '../iap-fixture.mjs';

const b = await serviceBrowser({ ...heartbeatFlags, ENABLE_VPS_DEPLOYMENTS: 'yes', ENABLE_SSH_PUSH:'yes', TEST_SSH:'yes' });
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
  await page.goto('https://admin.example.invalid/settings');
  const ssh = page.locator('#ssh-panel');
  const press = name => ssh.getByRole('button',{name,exact:true}).click();
  await page.locator('#ssh-toggle').click(); await press('添加 SSH 连接');
  await ssh.getByLabel('SSH 连接名称').fill('Demo'); await ssh.getByLabel('公网地址').fill('example.org');
  await ssh.getByLabel('主机指纹 SHA256').fill('SHA256:'+'B'.repeat(43));
  await press('生成专用密钥'); await ssh.getByText(/^ssh-ed25519 /).waitFor();
  await press('验证连接'); await ssh.getByText(/验证通过/).waitFor();
  const { account } = await accountFixture();
  const upload = () => ssh.getByLabel('IAP 服务账号 JSON').setInputFiles({
    name:'fixture.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(account)),
  });
  await press('添加 SSH 连接');
  const route = ssh.getByLabel('SSH 通道');
  await route.selectOption('iap'); await upload(); await route.selectOption('direct');
  assert.ok(await ssh.getByLabel('IAP 服务账号 JSON').isHidden());
  await route.selectOption('iap'); assert.equal(await ssh.getByLabel('IAP 服务账号 JSON').inputValue(),'');
  assert.ok(await ssh.getByLabel('公网地址').isHidden()); assert.ok(await ssh.getByLabel('SSH 端口').isDisabled());
  await ssh.getByLabel('SSH 连接名称').fill('Tunnel'); await ssh.getByLabel('Google Cloud 项目 ID').fill(iap.project);
  await ssh.getByLabel('可用区 Zone').fill(iap.zone); await ssh.getByLabel('虚拟机名称').fill(iap.instance);
  await ssh.getByLabel('主机指纹 SHA256').fill('SHA256:'+'B'.repeat(43)); await upload();
  assert.ok(await ssh.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await press('生成专用密钥'); await ssh.getByText(/Tunnel · IAP · .*待验证/).waitFor();
  await press('轮换凭据'); await upload(); await press('验证并轮换');
  await ssh.getByText(/Tunnel · IAP · .*验证通过/).waitFor();
  assert.equal(await ssh.locator('code').count(),2); assert.doesNotMatch(await ssh.innerText(),/gserviceaccount|PRIVATE KEY/);
  await ready(page); await page.locator('#ssh-toggle').click(); await press('新建 VPS 服务');
  await ssh.getByLabel('SSH 目标').selectOption({label:'Tunnel · IAP · deploy@demo-123/us-central1-a/test-vm:22'});
  await ssh.getByLabel('镜像摘要 SHA256').fill(digests[0]); await press('预览 SSH 部署');
  await ssh.getByText(/将创建独立数据卷/).waitFor();
  assert.ok(await ssh.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await ssh.getByLabel(/管理令牌/).fill(crypto.randomUUID()); await ssh.getByLabel(/API 密钥/).fill(crypto.randomUUID());
  await press('确认 SSH 部署'); await ssh.getByText(/已排队|容器健康/).waitFor();
  assert.equal(await ssh.locator('input[type=password]').count(),0);
  assert.equal(b.requests.filter(r => r.path.endsWith('/ssh/submit')).length,1);
  assert.equal(b.state.dispatches,0);
  assert.deepEqual(b.errors, []); console.log('VPS browser flow passed');
} finally { await b.close(); }
