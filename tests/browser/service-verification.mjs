import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { serviceBrowser, ready } from './service-fixture.mjs';
import { updatedSha } from '../cloud/service-fixture.mjs';
const suite=await serviceBrowser(),{page,state,f,auth,github,input,resource,preview,submit,machine,receipt,api,service,errors}=suite;
const directory=process.env.UI_EVIDENCE_DIR??'test-results';await mkdir(directory,{recursive:true});
try{
  const first=await preview();assert.equal((await submit(first)).status,200);
  receipt(await(await machine()).json());await api('reconcile',{taskId:first.taskId});
  const update=await service('plan',{...input,github,repository:'owner/repo',sourceSha:updatedSha,instance:{id:first.taskId,previousTaskId:first.taskId}});
  assert.equal(update.status,200,update.text);const plan=update.json();assert.equal((await submit(plan)).status,200);
  const owner=(await f.call('/api/admin/state',{token:auth.token})).json().ownerId;
  const ns=await f.mf.getDurableObjectNamespace('CONNECTED_TASKS');
  const job=await ns.get(ns.idFromName('connected/v1/'+plan.taskId)).inspect(owner);
  receipt(await(await machine()).json(),'unknown',{errorCode:'NACCOUNT_PRESERVATION_FAILED'});
  await api('reconcile',{taskId:plan.taskId});await ready(page);
  await page.getByText('结果未确认',{exact:true}).waitFor();
  await page.getByRole('button', { name: '占用通道 1', exact: true }).click();
  assert.ok((await page.locator('.service-title').textContent()).includes(plan.taskId));
  state.runStatus='in_progress';await page.getByRole('button',{name:'验证可用性',exact:true}).click();
  await page.getByText('验证中',{exact:true}).waitFor();assert.equal(state.dispatches,3);assert.equal(state.request.action,'verify');
  const parent = page.locator('.service-row .service-status');
  assert.equal(await parent.textContent(), '结果未确认');
  const permit=await(await machine()).json();assert.equal(permit.secrets.CLOUDFLARE_API_TOKEN,'verification-not-applicable');receipt(permit);
  await ready(page);await page.getByText('可用性已验证',{exact:true}).waitFor();
  await page.getByRole('button', { name: '未确认 1', exact: true }).waitFor();
  await page.getByRole('button', { name: '待验证 0', exact: true }).waitFor();
  assert.equal(await parent.textContent(), '结果未确认');
  assert.equal(await parent.getAttribute('data-tone'), 'warning');
  await page.getByRole('button',{name:'详情',exact:true}).click();
  assert.equal(await page.getByText('NACCOUNT_PRESERVATION_FAILED',{exact:true}).count(),1);
  assert.equal(await page.getByRole('button',{name:'升级',exact:true}).isDisabled(),true);
  assert.equal(await page.getByRole('button',{name:'删除',exact:true}).isDisabled(),true);
  assert.equal(await page.locator('.service-details').getByText('结果未确认',{exact:true}).count(),1);
  const prior=state.provider,versionId='00000000-0000-0000-0000-000000000001';
  state.resources=null;
  state.provider=(request, context)=>{
    const match=/\/workers\/scripts\/test-worker\/(deployments|settings)$/.exec(request.url);
    if(!match)return prior(request,context);
    assert.equal(request.method,'GET');
    return Response.json({success:true,result:match[1]==='deployments'
      ?{deployments:[{id:'00000000-0000-0000-0000-000000000002',created_on:new Date(job.submittedAt).toISOString(),versions:[{version_id:versionId,percentage:100}]}]}
      :{bindings:[{name:'DB',type:'d1',id:resource.remoteId}]}});
  };
  const observe=page.getByRole('button',{name:'核对现场版本',exact:true});
  await observe.click();const dialog=page.getByRole('dialog');await dialog.getByText(versionId,{exact:true}).waitFor();
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  assert.equal((await service('service-state',{instanceId:first.taskId,reconcile:false})).json().observation,null);
  await observe.click();await dialog.getByText(versionId,{exact:true}).waitFor();
  await dialog.getByRole('button',{name:'确认登记',exact:true}).click();
  await page.getByText('现场登记：目标 v2.0.0',{exact:true}).waitFor();
  await page.getByText('历史保全未确认',{exact:true}).waitFor();
  assert.equal(await parent.getAttribute('data-tone'), 'warning');
  assert.equal(await page.locator('.service-row').getByText('可用性已验证',{exact:true}).count(),1);
  assert.equal(await page.getByText('结果未确认',{exact:true}).count(),1);
  assert.equal(await page.getByText('通过',{exact:true}).count(),1);
  assert.equal(await page.getByRole('button',{name:'升级',exact:true}).isDisabled(),true);
  assert.equal(state.dispatches,3);
  for(const width of [1440,390,320]){await page.setViewportSize({width,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await page.screenshot({path:join(directory,`service-verify-${width}.png`)});}
  assert.deepEqual(errors,[]);console.log('Availability and observation records, immutable failure history, controls and narrow layout passed.');
}finally{await suite.close();}
