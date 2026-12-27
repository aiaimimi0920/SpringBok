import assert from 'node:assert/strict';
import { configurePreviewFixture } from './preview-fixture.mjs';
import { updatedSha } from './service-fixture.mjs';
import { deploymentDeclaration, deploymentTargets } from '../../cloud/deployment-contract.mjs';
import { migratedClaimKeys } from '../../cloud/domain-migration.mjs';

const brand = {path:['server','entry'],label:'用户入口',type:'text',required:false,template:null};
const account='a'.repeat(32), apiHost='https://auth.example.com', brandHost='https://account.example.com', oldHost='https://old.example.com';
const bare = ({executionEnabled,...body})=>body;

export async function domainMigrationCase(x, recover=false) {
  const {f,state,complete,machine,input,auth}=configurePreviewFixture(x);
  const csrf=(await x.session()).csrf, post=(route,body)=>x.post(route,body,csrf);
  const oldProvider=state.provider, zone={id:'d'.repeat(32),name:'example.com',account:{id:account},status:'active'};
  let occupied=false;
  state.provider=async(request,context)=>{
    const url=new URL(request.url);
    if(url.origin==='https://api.cloudflare.com'&&url.pathname.startsWith('/client/v4/zones')){
      assert.equal(request.method,'GET');
      if(url.pathname.endsWith('/dns_records')){
        const rows=occupied?[{type:'CNAME',name:url.searchParams.get('name')}]:[];
        return Response.json({success:true,result:rows,result_info:{total_count:rows.length}});
      }
      return Response.json({success:true,result:url.pathname.endsWith('/zones')?[zone]:zone});
    }
    return oldProvider(request,context);
  };
  // CSRF is bound to the exact JWT, not just its owner. Setup may cross a second boundary.
  const token = f.jwt(), session = await f.call('/api/admin/state', { token });
  assert.equal(session.status, 200);
  const owner = { token, headers: { 'x-csrf-token': session.json().csrf } };
  const listing=await f.call('/api/admin/resources',{...owner,body:{action:'discover',connectionId:input.cloudflare.id,kind:'zone',cursor:''}});
  assert.equal(listing.status, 200, listing.text);
  const reg=await f.call('/api/admin/resources',{...owner,body:{action:'register',connectionId:input.cloudflare.id,kind:'zone',listingId:listing.json().id,resourceId:zone.id}});
  assert.equal(reg.status, 200, reg.text);
  const {id,revision}=reg.json().resource, choice=subdomain=>({resource:{id,revision},subdomain});
  const first=(await post('plan',{...input,values:{url:oldHost}})).json();
  assert.equal((await post('submit',bare(first))).status,200);
  complete(await (await machine()).json());
  const current=async()=>{const r=await post('service-state',{instanceId:first.taskId,reconcile:true});assert.equal(r.status,200,r.text);return r.json();};
  const before=await current();assert.equal(before.canUpdate,true);
  const d=structuredClone(state.declaration);d.fields.push(brand);d.defaults.server.entry='';
  d.targets.push({account:'runtime',kind:'domain',path:brand.path}); state.updateDeclaration=d;
  const body={...input,sourceSha:updatedSha,instance:{id:first.taskId,previousTaskId:first.taskId},domainMigration:true,
    domains:{url:choice('auth'),'server.entry':choice('account')}};
  const {domainMigration,domains,...ordinary}=body;
  for(const other of [{...ordinary,domains},ordinary,{...body,instance:undefined},{...body,domainMigration:false},
    {...body,domains:{}},{...body,values:{url:apiHost}},{...body,domains:{url:choice('old')}},{...body,domains:{url:choice('auth')}},
    {...body,domains:{...domains,url:{...domains.url,resource:{id,revision:55}}}}]){
    assert.equal((await post('plan',other)).status,409);
  }
  for(const mutation of [
    v=>v.fields[0].label='changed',v=>v.resources[0].nameTemplate='{instance}-other',
    v=>v.defaults.vars.unrelated=true,v=>v.targets.reverse(),v=>v.fields.at(-1).required=true,
  ]){
    state.updateDeclaration=structuredClone(d);mutation(state.updateDeclaration);
    assert.equal((await post('plan',body)).status,409);
  }
  state.updateDeclaration=d;
  const locks=await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS'),lock=locks.get(locks.idFromName('deployment-account/v1/'+account));
  await lock.registerImported(auth.ownerId,'im-'+'a'.repeat(32),account,['https://taken.example.com'],{id:'foreign',repository:'other/app'});
  assert.equal((await post('plan',{...body,domains:{...domains,url:choice('taken')}})).json().error,'resource-identity-conflict');
  const planned=await post('plan',body);assert.equal(planned.status,200,planned.text);const ticket=planned.json();
  const expected=structuredClone(before.configuration);expected.url=apiHost;expected.server.entry=brandHost;
  assert.deepEqual(ticket.plan.configuration,expected);
  assert.deepEqual(ticket.plan.resources,before.instance.resources);
  assert.deepEqual(ticket.plan.operation.domainMigration,[{path:'server.entry',from:null,to:brandHost},{path:'url',from:oldHost,to:apiHost}]);
  occupied=true;assert.equal((await post('submit',bare(ticket))).json().error,'domain-dns-not-empty');occupied=false;
  const changed=structuredClone(bare(ticket));changed.plan.operation.domainMigration[0].to='https://other.example.com';
  assert.equal((await post('submit',changed)).status,409);assert.equal(state.dispatches,1);
  if(recover){
    const blocker='dc-'+'2'.repeat(32);
    await lock.competeAfterInspection(auth.ownerId,blocker,account,'other/repo/busy',[],'d'.repeat(64));
    assert.equal((await post('submit',bare(ticket))).json().error,'account-lane-busy');
    assert.equal((await x.service('resume-plan',{taskId:ticket.taskId})).json().error,'account-lane-busy');
    await lock.release(blocker); await f.restart();
    const resume=await x.service('resume-plan',{taskId:ticket.taskId});assert.equal(resume.status,200,resume.text);
    const {instance,...confirmation}=resume.json();assert.equal(instance.id,first.taskId);assert.equal(confirmation.digest,ticket.plan.digest);
    occupied=true;assert.equal((await x.service('resume-submit',confirmation)).json().error,'domain-dns-not-empty');occupied=false;
    assert.equal(state.dispatches,1);assert.equal((await x.service('resume-submit',confirmation)).status,200);
    assert.equal((await x.service('resume-submit',confirmation)).status,409);
  }else assert.equal((await post('submit',bare(ticket))).status,200);
  assert.equal(state.dispatches,2);assert.equal(state.created.length,1);
  assert.equal(state.request.action,'update');assert.deepEqual(state.request.configuration,expected);assert.equal(state.request.context,undefined);
  const permit=await (await machine()).json();await f.restart();complete(permit);
  assert.equal((await current()).job.status,'succeeded');assert.equal((await post('submit',bare(ticket))).status,200);assert.equal(state.dispatches,2);
  const nextSha='e'.repeat(40);state.declaration=d;state.manifestOverride.version='3.0.0';
  const rehearsal=await x.service('plan',{action:'rehearse',instanceId:first.taskId,previousTaskId:ticket.taskId,sourceSha:nextSha,environment:'test-123456789abc'});
  assert.equal(rehearsal.status,200,rehearsal.text);
  const preview=rehearsal.json().plan;assert.equal(preview.configuration.server.entry,'');
  assert(preview.operation.context.source.resources.some(r=>r.remoteId===brandHost));
  assert(preview.operation.context.resources.every(r=>![brandHost,apiHost,oldHost].includes(r.remoteId)));
  const next=await post('plan',{...ordinary,sourceSha:nextSha,instance:{id:first.taskId,previousTaskId:ticket.taskId}});
  assert.equal(next.status,200,next.text);assert.equal(next.json().plan.operation.domainMigration,undefined);
  assert.equal((await post('submit',bare(next.json()))).status,200);complete(await (await machine()).json());assert.equal((await current()).job.status,'succeeded');
  assert.equal(state.created.length,1);assert.equal(state.dispatches,3);
  const newLocks=await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS'),guard=newLocks.get(newLocks.idFromName('deployment-account/v1/'+account));
  for(const target of [oldHost,apiHost,brandHost])assert.equal(await guard.claimError(auth.ownerId,'dc-'+'8'.repeat(32),account,'foreign/app/test',['identity:'+target],'f'.repeat(64)),'resource-identity-conflict');
  // An attested deletion can release current keys but cannot certify a detached hostname.
  const removal='dc-'+'7'.repeat(32),digest='7'.repeat(64);
  await guard.claimDeletion(auth.ownerId,first.taskId,removal,account,[apiHost,brandHost],digest);await guard.finishDeletion(auth.ownerId,first.taskId,removal,digest);
  assert.equal(await guard.claimError(auth.ownerId,'dc-'+'8'.repeat(32),account,'foreign/app/test',['identity:'+oldHost],'f'.repeat(64)),'resource-identity-conflict');
  await guard.claim(auth.ownerId,'dc-'+'9'.repeat(32),account,'foreign/app/test',['identity:'+apiHost],'f'.repeat(64));
  for(const change of [v=>v.accountMode='multiple',v=>v.target='cloudflare-suite',v=>v.defaults.server.entry=null,v=>v.fields.at(-1).type='json']){
    const bad=structuredClone(d);change(bad);assert.throws(()=>deploymentDeclaration(bad));
  }
  assert.throws(()=>deploymentTargets(d,{...expected,server:{...expected.server,entry:'https://example.com/not-an-origin'}}));
  assert.throws(()=>migratedClaimKeys(['identity:'+oldHost,'identity:owned'],['identity:'+apiHost],[{path:'url',from:oldHost,to:apiHost}]));
}
