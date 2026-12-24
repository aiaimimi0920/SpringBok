import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {serviceBrowser,ready} from './service-fixture.mjs';
import {updatedSha} from '../cloud/service-fixture.mjs';
import {blockedUpdate,configurePreviewFixture} from '../cloud/preview-fixture.mjs';
const suite=await serviceBrowser(),{page,service,input,github,submit,receipt,machine,state,errors}=suite;
const directory=process.env.UI_EVIDENCE_DIR??'test-results';await mkdir(directory,{recursive:true});
try {
  const first=(await service('plan',{...input,github,repository:'owner/repo'})).json();await submit(first);
  receipt(await(await machine()).json());await service('service-state',{instanceId:first.taskId,reconcile:true});
  const next=(await service('plan',{...input,github,repository:'owner/repo',sourceSha:updatedSha,instance:{id:first.taskId,previousTaskId:first.taskId}})).json();await submit(next);
  const original=state.provider;
  state.provider=async(request,context)=>{
    const response=await original(request,context);
    if(request.url.endsWith('/actions/runs/456'))return Response.json({...await response.json(),status:'completed',conclusion:'failure'});
    if(request.url.endsWith('/dispatches'))return Response.json({...await response.json(),workflow_run_id:789,run_url:'https://api.github.com/repos/owner/executor/actions/runs/789',html_url:'https://github.com/owner/executor/actions/runs/789'});
    return response;
  };
  await ready(page);const button=page.getByRole('button',{name:'恢复升级',exact:true});await button.click();
  const dialog=page.getByRole('dialog',{name:'恢复升级',exact:true}),confirm=dialog.getByRole('button',{name:'确认恢复升级',exact:true});
  await confirm.waitFor();await page.waitForFunction(()=>!document.querySelector('dialog[open] button.primary').disabled);
  assert.match(await dialog.getByRole('status').innerText(), /未领取执行许可.*重新派发一次/);
  assert.equal(state.dispatches,2);await dialog.getByRole('button',{name:'取消',exact:true}).click();assert.equal(state.dispatches,2);
  await button.click();await page.waitForFunction(()=>!document.querySelector('dialog[open] button.primary').disabled);
  for(const width of [1440,390]){await page.setViewportSize({width,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await page.screenshot({path:join(directory,`restart-update-${width}.png`)});}
  await confirm.click();await page.waitForFunction(()=>!document.querySelector('dialog[open]'));
  assert.equal(state.dispatches,3);assert.equal((await service('state',{taskId:next.taskId})).json().attempts.length,1);
  assert.deepEqual(errors,[]);console.log('unstarted update browser: cancellation, confirmation, 2 widths, one dispatch passed');
} finally {await suite.close();}

const replacement = configurePreviewFixture(await serviceBrowser());
try {
  const { page, state, errors } = replacement;
  const { draft, update } = await blockedUpdate(replacement);
  state.finalVersion = '3.0.0';
  await ready(page);
  const open = page.getByRole('button', { name: '替换升级', exact: true });
  const dialog = page.getByRole('dialog', { name: '替换升级' });
  const input = dialog.getByLabel('目标提交 SHA');
  const review = dialog.getByRole('button', { name: '核对版本' });
  await open.click();
  await input.fill('abc'); assert.equal(await review.isDisabled(), true);
  await input.fill(updatedSha); await review.click();
  await page.waitForFunction(() => !document.querySelector('dialog[open] input').disabled);
  assert.ok(await dialog.getByRole('status').innerText());
  // Usage and visibility refreshes can replace the entire list behind the modal.
  const original = await open.elementHandle();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
  await page.waitForFunction(button => !button.isConnected, original);
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.dataset.focusKey?.endsWith('/supersede'));
  assert.equal(await open.evaluate(button => button === document.activeElement), true);
  await open.click(); await input.fill(draft.sourceSha); await review.click();
  const confirm = dialog.getByRole('button', { name: '确认替换并升级' });
  await confirm.waitFor();
  assert.match(await dialog.innerText(), /1\.0\.0[\s\S]*2\.0\.0[\s\S]*3\.0\.0/);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth && document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: join(directory, `supersede-${width}.png`) });
  }
  assert.equal(state.dispatches, 1);
  await confirm.click(); await dialog.waitFor({ state: 'detached' });
  await open.waitFor({ state: 'detached' });
  assert.equal(state.dispatches, 2); assert.equal(state.request.sourceSha, draft.sourceSha);
  assert.equal((await replacement.service('state', { taskId: update.taskId })).json().status, 'superseded');
  assert.deepEqual(errors, []); console.log('supersede browser: validation, Escape, review, two widths and final-only dispatch passed');
} finally { await replacement.close(); }
