import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fakeToken } from '../cloud/connections-fixture.mjs';

export async function checkConnectionLineage({ page, f, state, token, counts, failNextRead }) {
  const headers = { 'x-csrf-token': (await f.call('/api/admin/state', { token })).json().csrf };
  const path = '/api/admin/connections';
  const seed = async body => {
    const response = await f.call(path, { token, headers, body });
    assert.equal(response.status, 200); return response.json();
  };
  state.provider = request => {
    const path = new URL(request.url).pathname;
    if (path === '/repos/owner/second') return Response.json({ id: 4, full_name: 'owner/second' });
    if (path === '/repos/owner/second/actions/workflows') return Response.json({ total_count: 0, workflows: [] });
    return new Response(null, { status: 404 });
  };
  const [parent] = (await seed({ action: 'connect', id: randomUUID(), name: '仓库账户', provider: 'github', accountId: '', token: fakeToken })).connections;
  const derive = async repository => (await seed({ action: 'use-repository', id: parent.id, revision: parent.revision, repository })).connection;
  const first = await derive('owner/repo'), second = await derive('owner/second');
  const row = connection => page.locator(`[data-connection-id="${connection.id}"]`);
  const stateOf = connection => row(connection).getAttribute('data-state');
  const states = () => Promise.all([stateOf(parent), stateOf(first), stateOf(second)]);
  const notice = text => page.getByText(text, { exact: true }).waitFor();
  const verify = connection => row(connection).getByRole('button', { name: '重新验证', exact: true }).click();
  const reload = async () => { await page.reload(); await notice('连接已刷新'); };
  await reload();
  assert.deepEqual(await states(), ['verified', 'verified', 'verified']);

  const before = counts();
  const replacement = 'synthetic-lineage-token-123456789';
  state.rejectRequest = request => new URL(request.url).pathname === '/repos/owner/repo' && request.headers.get('authorization') === 'Bearer ' + replacement;
  await row(parent).getByRole('button', { name: '更新凭据' }).click();
  await page.locator('#connection-rotate-token').fill(replacement);
  await page.locator('#connection-rotate-confirm').click(); await notice('凭据已更新，只读验证通过');
  assert.deepEqual(await states(), ['verified', 'failed', 'verified'], 'a valid account token need not pass the read check for every repository');
  assert.deepEqual(counts(), { posts: before.posts + 1, reads: before.reads + 1 });
  state.rejectRequest = null;
  await verify(first); await notice('连接已保存，只读验证通过');
  assert.equal(await stateOf(first), 'verified', 'the next action must use the child revision committed by rotation');

  state.reject = true;
  await verify(parent); await notice('验证失败，已标记为不可用；请检查权限或平台状态');
  assert.deepEqual(await states(), ['failed', 'unavailable', 'unavailable']);
  state.reject = false;
  await verify(parent); await notice('连接已保存，只读验证通过');
  assert.deepEqual(await states(), ['verified', 'unavailable', 'unavailable'], 'a recovered parent does not implicitly rebind stale children');

  // The write is real, only its subsequent metadata read is interrupted.
  const beforeOutage = counts();
  failNextRead();
  await verify(second); await notice('连接变更已记录，但列表读取失败；请刷新连接');
  assert.equal(await page.locator('#connections-list li').count(), 0, 'old revisions must not remain actionable');
  assert.equal(await page.locator('#connection-save').isDisabled(), true);
  await page.locator('#connections-refresh').click(); await notice('连接已刷新');
  assert.deepEqual(await states(), ['verified', 'unavailable', 'verified']);
  assert.deepEqual(counts(), { posts: beforeOutage.posts + 1, reads: beforeOutage.reads + 2 }, 'retry reads, never the confirmed write');

  const beforeDisable = counts();
  await row(parent).getByRole('button', { name: '停用', exact: true }).click();
  await page.locator('#connection-disable-confirm').click(); await notice('连接已停用');
  const visible = await states();
  assert.deepEqual(visible, ['disabled', 'unavailable', 'unavailable']);
  const snapshot = (await f.call(path, { token })).json().connections;
  for (const child of [first, second]) {
    const saved = snapshot.find(item => item.id === child.id);
    assert.equal(saved.state, 'verified'); assert.equal(saved.deploymentAvailable, false);
    assert.match(await row(child).locator('.connection-state').textContent(), /不可用于新部署/);
  }
  assert.deepEqual(counts(), { posts: beforeDisable.posts + 1, reads: beforeDisable.reads + 1 });
  await reload(); assert.deepEqual(await states(), visible, 'same-page results must match a fresh snapshot');
  assert.ok(state.requests.every(request => request.method === 'GET'), 'no provider mutations');
}
