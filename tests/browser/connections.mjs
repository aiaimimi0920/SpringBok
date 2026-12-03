import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { connectionsFixture, fakeToken } from '../cloud/connections-fixture.mjs';
import { origin } from '../cloud/admin-fixture.mjs';
import { checkConnectionLineage } from './connection-lineage.mjs';
const { f, state } = await connectionsFixture();
let browser;
try {
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1280, height: 950 } }), errors = [];
  let token = f.jwt(), posts = 0, connectionReads = 0, holdWrite = null, rejectRead = false;
  await context.route('**/*', async route => {
    const request = route.request(); assert.equal(new URL(request.url()).origin, origin);
    if (request.method() === 'POST') { posts++; const hold = holdWrite; holdWrite = null; if (hold) await hold(); }
    else if (new URL(request.url()).pathname === '/api/admin/connections') {
      connectionReads++;
      if (rejectRead) { rejectRead = false; return route.fulfill({ status: 503, body: '' }); }
    }
    const response = await f.mf.dispatchFetch(request.url(), { method: request.method(), headers: { ...request.headers(), 'cf-access-jwt-assertion': token },
      ...(request.postData() === null ? {} : { body: request.postData() }) });
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
  });
  const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/'); await page.getByRole('link', { name: '连接设置' }).click();
  await page.getByText('连接已刷新', { exact: true }).waitFor();
  await page.locator('#connection-name').fill('生产 Cloudflare'); await page.locator('#connection-target').fill('a'.repeat(32));
  await page.locator('#connection-token').fill(fakeToken);
  await page.locator('#connection-save').evaluate(button => { button.click(); button.click(); });
  await page.getByText('连接已保存，只读验证通过', { exact: true }).waitFor(); assert.equal(posts, 1);
  assert.equal(await page.locator('#connection-token').inputValue(), '');
  await page.reload(); await page.getByText('连接已刷新', { exact: true }).waitFor();
  assert.equal(await page.locator('#connections-list li').count(), 1);
  await page.locator('#connection-provider').selectOption('github');
  await page.locator('#connection-name').fill('应用仓库'); await page.locator('#connection-target').fill('owner/repo'); await page.locator('#connection-token').fill(fakeToken);
  await page.locator('#connection-save').click(); await page.getByText('连接已保存，只读验证通过', { exact: true }).waitFor();
  assert.equal(posts, 2); assert.equal(await page.locator('#connections-list li').count(), 2);
  state.reject = true;
  await page.locator('#connection-provider').selectOption('github');
  await page.locator('#connection-name').fill('无效凭据测试'); await page.locator('#connection-target').fill('owner/repo'); await page.locator('#connection-token').fill(fakeToken);
  await page.locator('#connection-save').click();
  await page.getByText('只读验证未通过，未保存凭据。请检查 Token、目标、权限或稍后再试', { exact: true }).waitFor();
  assert.equal(posts, 3); assert.equal(await page.locator('#connections-list li').count(), 2, '422 validation failure must preserve session and existing connections');
  assert.equal(await page.locator('#connection-save').isDisabled(), false);
  state.reject = false; await page.locator('#connection-clear').click();
  const order = () => page.locator('#connections-list li').evaluateAll(items => items.map(item => item.dataset.connectionId));
  const initialOrder = await order(), initialReads = connectionReads;
  const rotateBtn = page.locator('#connections-list li').first().getByRole('button', { name: '更新凭据', exact: true });
  await rotateBtn.click(); await page.keyboard.press('Escape');
  assert.equal(await rotateBtn.evaluate(el => el === document.activeElement), true);
  await rotateBtn.click(); await page.locator('#connection-rotate-token').fill('rotated-browser-token-1234567890');
  await page.locator('#connection-rotate-confirm').click();
  await page.getByText('凭据已更新，只读验证通过', { exact: true }).waitFor();
  assert.equal(posts, 4); assert.equal(await page.locator('#connection-rotate-token').inputValue(), '');
  assert.deepEqual(await order(), initialOrder, 'editing a standalone connection must not move its row');
  assert.equal(connectionReads, initialReads, 'a standalone edit needs no follow-up read');
  const directory = process.env.CONNECTIONS_EVIDENCE_DIR ?? 'test-results'; await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, 'connections-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const first = page.locator('#connections-list li').first(); await first.getByRole('button', { name: '停用', exact: true }).click();
  await page.keyboard.press('Escape'); assert.equal(posts, 4);
  await first.getByRole('button', { name: '停用', exact: true }).click(); await page.locator('#connection-disable-confirm').click();
  await page.getByText('连接已停用', { exact: true }).waitFor(); assert.equal(posts, 5);
  assert.deepEqual(await order(), initialOrder);
  assert.equal(await first.getByRole('button', { name: '重新验证' }).isDisabled(), true);
  const remaining = page.locator(`#connections-list li[data-connection-id="${initialOrder[1]}"]`);
  state.reject = true; await remaining.getByRole('button', { name: '重新验证' }).click();
  await page.getByText('验证失败，已标记为不可用；请检查权限或平台状态', { exact: true }).waitFor();
  assert.match(await page.locator('#connections-list').textContent(), /验证失败，不可用/);
  assert.doesNotMatch(await page.locator('body').textContent(), new RegExp(fakeToken));
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  await page.screenshot({ path: join(directory, 'connections-mobile.png'), fullPage: true });
  state.reject = false;
  let releaseWrite;
  const held = new Promise(resolve => { holdWrite = async () => { resolve(); await new Promise(release => { releaseWrite = release; }); }; });
  const beforePosts = posts, beforeReads = connectionReads;
  await page.locator('#connections-list li[data-state="failed"]').getByRole('button', { name: '重新验证', exact: true }).click();
  await held;
  await page.evaluate(() => {
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  assert.equal(await page.locator('#connections-list li').count(), 0);
  assert.equal(await page.locator('#connection-save').isDisabled(), true);
  assert.equal(connectionReads, beforeReads, 'a restored page must wait for the outstanding mutation to settle');
  releaseWrite();
  await page.getByText('连接已刷新', { exact: true }).waitFor();
  assert.equal(await page.locator('#connections-list li').count(), 2);
  assert.equal(await page.locator('#connection-save').isEnabled(), true);
  assert.equal(posts, beforePosts + 1, 'page restoration must never replay the mutation');
  assert.equal(connectionReads, beforeReads + 1, 'mutation settlement must drain the pending read-only refresh once');
  await checkConnectionLineage({ page, f, state, token, counts: () => ({ posts, reads: connectionReads }), failNextRead: () => { rejectRead = true; } });
  await page.locator('#connection-token').fill(fakeToken); token = 'invalid'; await page.locator('#connections-refresh').click();
  await page.getByText('身份验证失败，请重新登录', { exact: true }).waitFor();
  assert.equal(await page.locator('#connection-token').inputValue(), ''); assert.equal(await page.locator('#connection-save').isDisabled(), true);
  assert.equal(await page.locator('#connections-list li').count(), 0); assert.deepEqual(errors, []);
  console.log('PASS Chrome + workerd connection settings: stable rows, parent rotation/recheck/disable, derived eligibility and revisions, snapshot failure without replay, page restoration, expired identity, mobile; synthetic providers only');
} finally { await browser?.close(); await f.close(); }
