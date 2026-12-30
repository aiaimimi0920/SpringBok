import test from 'node:test';
import assert from 'node:assert/strict';
import { connectedFixture } from './connected-fixture.mjs';
import { fakeToken } from './connections-fixture.mjs';
import { randomUUID } from 'node:crypto';
import { manifest } from './sba-fixture.mjs';
const nextTask=()=>`dc-${randomUUID().replaceAll('-','')}`;
test('instance lane reports only actual owner-scoped holders, then release without changing the receipt', async t => {
  const { f, auth, preview, submit, api, machine, receipt } = await connectedFixture();
  t.after(() => f.close());
  const ticket = await preview(), id = ticket.taskId;
  const read = async reconcile => (await api('service-state', { instanceId: id, reconcile })).json();
  assert.equal((await submit(ticket)).status, 200);
  assert.deepEqual((await read(false)).lane, { status: 'held', taskIds: [id] });
  const ns = await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS');
  const locks = ns.get(ns.idFromName('deployment-account/v1/' + 'a'.repeat(32)));
  assert.deepEqual(await locks.instanceHolders('f'.repeat(64), id, null), []);
  assert.deepEqual(await locks.instanceHolders(auth.ownerId, nextTask(), null), []);
  receipt(await (await machine()).json(), 'deployed-unverified');
  const state = await read(true);
  assert.equal(state.job.status, 'deployed-unverified');
  assert.deepEqual(state.lane, { status: 'not-held', taskIds: [] });
});
test('opt-in health check aggregates read evidence, pin and ownership without reserving or dispatching', async t => {
  const { f, auth, post, input, state, api } = await connectedFixture();
  t.after(() => f.close());
  const check = async () => (await post({ ...input, healthCheck: true })).json();
  assert.equal((await post({ ...input, healthCheck: 1 })).status, 409);
  assert.equal((await post(input)).json().checks, undefined);
  state.requests.length = 0;
  const good = await check();
  assert.deepEqual(good.draft, input); assert.ok(good.confirmation);
  assert.deepEqual(good.checks, { connections: [{ role: 'github', status: 'readable' }, { role: 'cloudflare', status: 'readable' }],
    writeAccess: 'untested', resources: 'clear', lane: 'free', build: 'not-required', executor: 'ready', blocked: false });
  const ns = await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS'), account = 'a'.repeat(32);
  const locks = ns.get(ns.idFromName('deployment-account/v1/' + account)), blocker = nextTask();
  await locks.claim(auth.ownerId, blocker, account, 'other/repo/busy', ['identity:test-worker'], 'a'.repeat(64));
  state.rejectRequest = r => r.url.endsWith('/accounts/' + account); state.executorDisabled = true;
  const { checks, executionEnabled, ...ticket } = await check();
  assert.equal(checks.connections[1].status, 'unconfirmed'); assert.equal(checks.executor, 'disabled');
  assert.equal(checks.lane, 'busy'); assert.equal(checks.resources, 'conflict'); assert.equal(checks.blocked, true);
  assert.equal(ticket.confirmation, null); assert.equal((await api('submit', ticket)).status, 409);
  assert.ok(!JSON.stringify(checks).includes(fakeToken)); assert.equal((await api('state', { taskId: ticket.taskId })).status, 409);
  await locks.release(blocker); state.rejectRequest = null; state.executorDisabled = false; state.executorSha = '9'.repeat(40);
  const stale = await check(); assert.equal(stale.checks.lane, 'free'); assert.equal(stale.checks.resources, 'conflict');
  assert.equal(stale.checks.executor, 'mismatch'); assert.equal(stale.confirmation, null);
  assert.ok(state.requests.every(r => r.method === 'GET')); assert.equal(state.dispatches, 0);
});
test('service index projects one head per instance, preserving legacy identity and exact history', async t => {
  const { f, auth } = await connectedFixture({ TEST_DENY_FULL_TASK_INDEX: 'yes' });
  t.after(() => f.close());
  const owner = auth.ownerId, ns = await f.mf.getDurableObjectNamespace('CONNECTIONS');
  const vault = ns.get(ns.idFromName('connections/v1/' + owner));
  const ids = [nextTask(), nextTask()], legacy = nextTask();
  const records = Array.from({ length: 256 }, (_, i) => ({ taskId: ids[i] ?? nextTask(), createdAt: i + 1,
    service: { id: ids[i % 2], action: i < 2 ? 'deploy' : 'update' }, preparation: { intent: 'private' } }));
  records.push({ taskId: legacy, createdAt: 257 });
  await vault.putCapacityRecords(owner, records.map(r => [r.taskId, JSON.stringify(r)]));
  const plan = (await vault.instanceQueryPlan(ids[0])).join(' ');
  assert.match(plan, /SEARCH connection_deployments USING INDEX deployment_instance/);
  assert.doesNotMatch(plan, /SCAN |TEMP B-TREE/);
  assert.deepEqual(await vault.instanceEntries(owner, ids[1], true), [records[255]]);
  assert.deepEqual(await vault.instanceEntries(owner, legacy), [records[256]]);
  await assert.rejects(vault.instanceEntries('f'.repeat(64), legacy));
  const { deployments } = await vault.serviceIndexData(owner);
  assert.deepEqual(deployments, records.slice(-3).reverse().map(({ taskId, createdAt, service = null }) => ({ taskId, createdAt, service })));
  assert.deepEqual((await vault.serviceLookup(owner, ids[0])).entries, records.filter(r => r.service?.id === ids[0]).reverse());
  assert.equal(await vault.activeServiceHead(owner, legacy), legacy);
  assert.equal(await vault.activeServiceHead(owner, records[255].taskId), ids[1]);
  await assert.rejects(vault.activeServiceHead(owner, ids[0]));
  await assert.rejects(vault.activeServiceHead('f'.repeat(64), legacy));
  await vault.mismatchTaskIdentity(records[255].taskId, legacy);
  await assert.rejects(vault.serviceIndexData(owner));
  await assert.rejects(vault.serviceLookup(owner, ids[1]));
  await vault.putCapacityRecords(owner, [[nextTask(), '{']]);
  await assert.rejects(vault.instanceEntries(owner, legacy, true), 'invalid JSON cannot be treated as an absent instance');
});
test('task summaries and exact reservation reads do not load the full deployment index', async t => {
  const { f, auth, session, preview, submit, api, state } = await connectedFixture({ TEST_DENY_FULL_TASK_INDEX: 'yes' });
  t.after(() => f.close());
  const owner = auth.ownerId, ns = await f.mf.getDurableObjectNamespace('CONNECTIONS');
  const vault = ns.get(ns.idFromName('connections/v1/' + owner));
  const list = () => f.call('/api/admin/deployments', session);
  assert.deepEqual((await list()).json(), { tasks: [], executionEnabled: true });

  const first = await preview(), secondId = nextTask(), missing = nextTask();
  const one = await vault.reserveDeployment(owner, first.taskId, first.plan);
  const two = await vault.reserveDeployment(owner, secondId, first.plan);
  const tasks = [two, one].map(({ taskId, createdAt }) => ({ taskId, createdAt }));
  assert.deepEqual((await list()).json(), { tasks, executionEnabled: true });
  const found = await vault.deploymentRecord(owner, first.taskId);
  assert.equal(found.taskId, first.taskId);
  assert.equal(found.digest, first.plan.digest);
  assert.equal(await vault.deploymentRecord(owner, missing), null);
  await assert.rejects(vault.deploymentRecord('f'.repeat(64), first.taskId));
  await assert.rejects(vault.deploymentSummaries('f'.repeat(64)));
  assert.equal((await api('state', { taskId: missing })).status, 409);
  assert.equal((await submit(first)).json().status, 'preparation-unconfirmed');
  assert.equal(state.dispatches, 0, 'reading an existing reservation must not dispatch it');

  await vault.mismatchTaskIdentity(secondId, first.taskId);
  await assert.rejects(vault.deploymentRecord(owner, secondId), 'a mismatched stored ID is not a missing task');
  const damaged = await list();
  assert.equal(damaged.status, 409);
  assert.equal(damaged.json().error, 'deployment-index-unavailable');
  assert.equal((await vault.deploymentRecord(owner, first.taskId)).digest, first.plan.digest);
});
test('new executor can submit, obtain its own permit and settle an exact receipt',async()=>{
  const {f,preview,submit,machine,receipt,api}=await connectedFixture();try{
    const next='9'.repeat(40);f.bindings.SBA_CONNECTED_EXECUTOR_SHA=next;await f.restart();
    const plan=await preview(),submitted=await submit(plan);assert.equal(submitted.status,200,submitted.text);
    const permit=await machine();assert.equal(permit.status,200);
    receipt(await permit.json());assert.equal((await api('reconcile',{taskId:plan.taskId})).json().job.status,'succeeded');
  }finally{await f.close();}
});
test('connected executor release pins new drafts without rewriting legacy or in-flight authority',async()=>{
  const {f,session,preview,submit,machine,receipt,api,post,input,state}=await connectedFixture();try{
    const old=await preview(),legacy=(await f.call('/api/admin/sba/state',session)).json();
    assert.equal((await submit(old)).status,200);
    const next='9'.repeat(40);f.bindings.SBA_CONNECTED_EXECUTOR_SHA=next;await f.restart();
    const fresh=await preview();
    assert.equal(fresh.plan.policy.github.executorSha,next);
    assert.equal(fresh.plan.policy.github.ref,`sba-executor-${next}`);
    assert.notEqual(fresh.plan.digest,old.plan.digest);
    assert.deepEqual((await f.call('/api/admin/sba/state',session)).json(),legacy);
    assert.equal((await api('state',{taskId:old.taskId})).status,200);
    const permit=await machine();assert.equal(permit.status,200);receipt(await permit.json());
    assert.equal((await api('reconcile',{taskId:old.taskId})).json().job.status,'succeeded');
    assert.equal(state.dispatches,1);
    f.bindings.SBA_CONNECTED_EXECUTOR_SHA='main';await f.restart();
    assert.equal((await post(input)).status,409);
  }finally{await f.close();}
});
test('executor release invalidates an unsubmitted old draft without dispatch',async()=>{
  const {f,preview,submit,state}=await connectedFixture();try{
    const old=await preview();f.bindings.SBA_CONNECTED_EXECUTOR_SHA='9'.repeat(40);await f.restart();
    assert.equal((await submit(old)).status,409);assert.equal(state.dispatches,0);
  }finally{await f.close();}
});
test('parallel slots persist, reject overlapping scopes, identities and owners, and release only the matching task',async()=>{
  const {f}=await connectedFixture();try{
    const account='a'.repeat(32),owner='1'.repeat(64),digest='c'.repeat(64);
    const locks=async()=>{const ns=await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS');return ns.get(ns.idFromName('deployment-account/v1/'+account));};
    let stub=await locks();const ids=Array.from({length:5},()=>nextTask());
    const inspect=async(...args)=>JSON.parse(await stub.laneSnapshot(...args));
    assert.deepEqual(await inspect(owner,null),{available:true});assert.deepEqual(await stub.laneTables(),[]);
    const claim=(i,who=owner,scope='repo/env'+i,ref='res'+i)=>stub.claim(who,ids[i],account,scope,[],digest,[ref],null,true);
    await Promise.all([claim(0),claim(1)]);
    assert.deepEqual(await stub.instanceHolders(owner, ids[1], null), [ids[1]]);
    assert.deepEqual(await inspect(owner,'repo/env2'),{available:true});
    assert.deepEqual(await inspect(owner,'repo/env1'),{available:false,blockingTaskIds:[ids[1]]});
    assert.deepEqual(await inspect(owner,null),{available:false,blockingTaskIds:ids.slice(0,2).sort()});
    assert.deepEqual(await inspect('2'.repeat(64),'repo/env2'),{available:false,blockingTaskIds:[]});
    await assert.rejects(stub.inspectLane(owner,'repo/env2',ids[0]));
    await assert.rejects(claim(2,owner,'repo/env1'));await assert.rejects(claim(2,owner,'repo/env2','res0'));
    await assert.rejects(claim(2,'2'.repeat(64)));await claim(2);await claim(3);
    await assert.rejects(claim(4));await f.restart();stub=await locks();
    assert.deepEqual(await inspect(owner,'repo/env4'),{available:false,blockingTaskIds:ids.slice(0,4).sort()});
    await stub.release(nextTask());await assert.rejects(claim(4));await stub.release(ids[0]);await claim(4);
    await stub.release(ids[0]);await claim(1);
    await assert.rejects(stub.bindCreated(owner,ids[0],digest,['identity:late'],ids[0]));
    await stub.bindCreated(owner,ids[1],digest,['identity:new'],ids[1]);
  }finally{await f.close();}
});
test('account lane serializes owners and retains claimed resources and environments after successful release',async()=>{
  const {f}=await connectedFixture();try{
    const ns=await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS'),stub=ns.get(ns.idFromName('deployment-account/v1/'+'a'.repeat(32))),one=nextTask(),two=nextTask();
    const claim=(owner,task,scope,keys)=>stub.claim(owner,task,'a'.repeat(32),scope,keys,'c'.repeat(64));
    await claim('1'.repeat(64),one,'owner/repo/first',['d1:one']);await assert.rejects(claim('2'.repeat(64),two,'other/repo/second',['d1:two']));
    await stub.release(one);await assert.rejects(claim('2'.repeat(64),two,'owner/repo/first',['d1:two']));await assert.rejects(claim('2'.repeat(64),two,'other/repo/second',['d1:one']));
    await claim('2'.repeat(64),two,'other/repo/second',['d1:two']);await f.restart();
    const restarted=(await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS'));await assert.rejects(restarted.get(restarted.idFromName('deployment-account/v1/'+'a'.repeat(32))).claim('3'.repeat(64),nextTask(),'a'.repeat(32),'new/repo/test',[],'c'.repeat(64)));
  }finally{await f.close();}
});
test('bootstrap is immutable, owner-bound and does not inherit legacy recovery; disabling execution blocks new permits',async()=>{
  const {f,auth,session,preview,submit,machine,api}=await connectedFixture();try{
    const plan=await preview();await submit(plan);const ns=await f.mf.getDurableObjectNamespace('CONNECTED_TASKS'),stub=ns.get(ns.idFromName('connected/v1/'+plan.taskId));
    await assert.rejects(stub.bootstrap('1'.repeat(64)));await assert.rejects(stub.initialize(auth.ownerId,plan.taskId,{...plan.plan,digest:'1'.repeat(64)}));await assert.rejects(stub.recoverUnstarted());
    const otherToken=f.jwt({sub:'other-owner'}),other=(await f.call('/api/admin/state',{token:otherToken})).json();
    assert.equal((await f.call('/api/admin/deployments/state',{token:otherToken,headers:{'x-csrf-token':other.csrf},body:{taskId:plan.taskId}})).status,409);
    assert.equal((await f.call('/api/admin/deployments',{token:otherToken})).json().tasks.length,0);
    f.bindings.ENABLE_CONNECTED_DEPLOYMENTS='no';await f.restart();assert.equal((await machine()).status,403);assert.equal((await api('state',{taskId:plan.taskId})).status,200);
    assert.equal((await f.call('/api/admin/sba/state',session)).json().job,null);
  }finally{await f.close();}
});
test('connected deployment isolates old SBA, dispatches once and recovers exact one-time receipt after restart',async()=>{
  const {f,state,session,api,preview,submit,machine,receipt}=await connectedFixture();try{
    const plan=await preview();assert.equal(plan.executionEnabled,true);
    const results=await Promise.all([submit(plan),submit(plan)]);assert.ok(results.every(r=>r.status===200),JSON.stringify(results));assert.equal(state.dispatches,1);
    assert.equal((await f.call('/api/admin/sba/state',session)).json().job,null);
    assert.equal((await machine('source')).status,200);assert.equal((await machine('source')).status,200);
    const response=await machine();assert.equal(response.status,200);const permit=await response.json();assert.equal(permit.secrets.CLOUDFLARE_API_TOKEN,fakeToken);
    assert.equal((await machine()).status,403);assert.equal((await machine('source')).status,403);await f.restart();
    receipt(permit);const reconciled=await api('reconcile',{taskId:plan.taskId});assert.equal(reconciled.status,200,reconciled.text);assert.equal(reconciled.json().job.status,'succeeded');assert.ok(!reconciled.text.includes(fakeToken));
    assert.equal((await f.call('/api/admin/deployments',session)).json().tasks[0].taskId,plan.taskId);
    assert.equal((await submit(await preview())).status,409);assert.equal(state.dispatches,1);
  }finally{await f.close();}
});
test('new task rejects forged plans, stale refs, disabled connections and cross-owner reads',async()=>{
  const {f,session,input,preview,submit,api}=await connectedFixture();try{
    const plan=await preview();const changed=structuredClone(plan);changed.plan.policy.configuration.database.id='forged';assert.equal((await submit(changed)).status,409);
    assert.equal((await api('state',{taskId:plan.taskId})).status,409);
    await f.call('/api/admin/connections',{...session,body:{action:'disable',...input.cloudflare}});assert.equal((await submit(plan)).status,409);
  }finally{await f.close();}
});
test('final configuration cannot hide legacy targets or resources in undeclared fields',async()=>{
  const {f,state,input,preview,submit}=await connectedFixture();try{
    const policy=JSON.parse(f.bindings.SBA_POLICY);policy.configuration={server:{name:'legacy-worker',url:'https://legacy.example.invalid'},database:{id:'12345678-1234-1234-1234-000000000000'},kvId:'b'.repeat(32)};f.bindings.SBA_POLICY=JSON.stringify(policy);await f.restart();
    state.declaration={...state.declaration,resources:[]};input.resources={};input.values['server.name']='legacy-worker';assert.equal((await submit(await preview())).status,409);
    input.values['server.name']='different-worker';for(const value of ['https://legacy.example.invalid','12345678-1234-1234-1234-000000000000','b'.repeat(32)]){input.values.vars={nested:{undeclared:value}};assert.equal((await submit(await preview())).status,409);}
    assert.equal(state.dispatches,0);
  }finally{await f.close();}
});
test('successful first deployment reserves Worker identity across changed environments and resource declarations',async()=>{
  const {f,state,input,preview,submit,machine,receipt,api}=await connectedFixture();try{
    const plan=await preview();await submit(plan);receipt(await (await machine()).json());assert.equal((await api('reconcile',{taskId:plan.taskId})).json().job.status,'succeeded');
    state.declaration={...state.declaration,resources:[]};input.resources={};input.environment='another-environment';const blocked=await preview();assert.equal((await submit(blocked)).status,409);assert.equal(state.dispatches,1);assert.equal((await api('state',{taskId:blocked.taskId})).json().status,'preparation-unconfirmed');
  }finally{await f.close();}
});
test('dispatch uncertainty cannot replay; approved in-flight connection disable does not erase authority',async()=>{
  const {f,state,session,input,preview,submit,machine,api,receipt}=await connectedFixture();try{
    const plan=await preview();state.dispatchLost=true;assert.equal((await submit(plan)).json().job.status,'dispatch-unknown');assert.equal((await submit(plan)).status,200);assert.equal(state.dispatches,1);
    await f.call('/api/admin/connections',{...session,body:{action:'disable',...input.cloudflare}});
    const permit=await machine();assert.equal(permit.status,200);receipt(await permit.json(),'unknown');const result=await api('reconcile',{taskId:plan.taskId});assert.equal(result.json().job.status,'unknown');
    assert.equal((await machine()).status,403);assert.equal((await api('reconcile',{taskId:plan.taskId})).json().job.status,'unknown');assert.equal(state.dispatches,1);
  }finally{await f.close();}
});
test('an approved task can use a disabled derived source only while its parent token is unchanged',async()=>{
  for (const rotate of [false,true]) {
    const {f,state,session,input,preview,submit,machine,api}=await connectedFixture();
    try {
      const mutate=body=>f.call('/api/admin/connections',{...session,body});
      const parent=(await mutate({action:'connect',id:randomUUID(),name:'GitHub',provider:'github',accountId:'',token:fakeToken})).json().connections[0];
      const child=(await mutate({action:'use-repository',id:parent.id,revision:parent.revision,repository:'owner/repo'})).json().connection;
      input.github={id:child.id,revision:child.revision};
      const plan=await preview();assert.equal((await submit(plan)).status,200);
      assert.equal((await mutate({action:'disable',...input.github})).status,200);
      if(rotate)assert.equal((await mutate({action:'rotate',id:parent.id,revision:parent.revision,token:'rotated-synthetic-token-abcdef123456'})).status,200);
      const source=await machine('source');assert.equal(source.status,rotate?403:200);
      if(rotate)assert.equal(source.headers.get('x-sba-denied-phase'),'secrets');
      const job=(await api('state',{taskId:plan.taskId})).json().job;
      assert.equal(job.permitAt,null);assert.equal(state.dispatches,1);
    }finally{await f.close();}
  }
});
test('source failures expose only bounded diagnostics and never consume a permit',async()=>{
  const {f,state,preview,submit,machine,api}=await connectedFixture();try{
    const plan=await preview();await submit(plan);const original=state.provider;
    for(const [status,type,body,reason] of [[403,'text/plain',fakeToken,'http'],[200,'text/html',fakeToken,'media'],[200,'application/x-git-upload-pack-result','','body-empty']]){
      state.provider=(request,context)=>request.url.endsWith('/repo.git/git-upload-pack')?new Response(body,{status,headers:{'content-type':type}}):original(request,context);
      const response=await machine('source');assert.equal(response.status,403);
      assert.equal(response.headers.get('x-sba-denied-phase'),'source');
      assert.equal(response.headers.get('x-sba-denied-reason'),reason);
      assert.equal(response.headers.get('x-sba-upstream-status'),String(status));
      assert.equal(await response.text(),JSON.stringify({error:'SBA_PERMIT_DENIED'}));
      assert.ok(!JSON.stringify([...response.headers]).includes(fakeToken));
      const job=(await api('state',{taskId:plan.taskId})).json().job;
      assert.equal(job.permitAt,null);assert.equal(job.result,null);assert.equal(job.status,'dispatched');
    }
    state.provider=original;assert.equal((await machine('source')).status,200);
    assert.equal((await machine()).status,200);assert.equal((await machine()).status,403);
  }finally{await f.close();}
});
test('connected diagnostic stages distinguish rejected identity, request and exact run',async()=>{
  const {f,state,preview,submit,machine,token}=await connectedFixture();try{
    await submit(await preview());
    for(const [patch,phase] of [[{run_attempt:'2'},'oidc']]){
      const response=await machine('source',{headers:{authorization:`Bearer ${token(patch)}`,'content-type':'application/json'}});
      assert.equal(response.status,403);assert.equal(response.headers.get('x-sba-denied-phase'),phase);
    }
    const origin=await machine('source',{headers:{authorization:`Bearer ${token()}`,'content-type':'application/json',origin:'https://evil.invalid'}});
    assert.equal(origin.status,403);assert.equal(origin.headers.get('x-sba-denied-phase'),'request');
    state.badTitle=true;const run=await machine('source');assert.equal(run.status,403);assert.equal(run.headers.get('x-sba-denied-phase'),'run');
    state.badTitle=false;assert.equal((await machine()).status,200);
  }finally{await f.close();}
});
test('machine bootstrap, OIDC, digest, browser context and exact GitHub run all fail closed',async()=>{
  const {f,state,preview,submit,machine,token}=await connectedFixture();try{
    const plan=await preview();await submit(plan);
    for(const extra of [{body:JSON.stringify({taskId:plan.taskId,requestDigest:'0'.repeat(64)})},{body:JSON.stringify({taskId:'dc-'+'1'.repeat(32),requestDigest:state.digest})},{headers:{authorization:`Bearer ${token({run_attempt:'2'})}`,'content-type':'application/json'}},{headers:{authorization:`Bearer ${token()}`,'content-type':'application/json',origin:'https://evil.invalid'}}])assert.equal((await machine('permit',extra)).status,403);
    state.badTitle=true;assert.equal((await machine()).status,403);state.badTitle=false;assert.equal((await machine()).status,200);
  }finally{await f.close();}
});

test('direct OIDC receipt callback and DO alarm settle tasks and release account lane without browser reconcile',async()=>{
  const {f,state,preview,submit,machine,api}=await connectedFixture({TEST_DENY_FULL_TASK_INDEX:'yes'});try{
    const first=await preview();await submit(first);
    const permit=await (await machine()).json();
    assert.equal(permit.receiptEndpoint,'https://runner.example.invalid/sba/v2/receipt');
    assert.equal(permit.checkpointEndpoint,undefined);
    const r=state.request;
    const envelope={schemaVersion:1,runId:456,runAttempt:1,executorSha:state.executorSha,requestDigest:state.digest,permitId:permit.permitId,
      result:{schemaVersion:r.schemaVersion,taskId:r.taskId,action:r.action,sourceSha:r.sourceSha,applicationVersion:r.applicationVersion,status:'succeeded',checks:[{id:'synthetic-check',passed:true}]}};
    const pushed=await machine('receipt',{body:JSON.stringify({taskId:first.taskId,envelope})});
    assert.equal(pushed.status,200);
    assert.equal((await api('state',{taskId:first.taskId})).json().job.status,'succeeded');
    const locks=await f.mf.getDurableObjectNamespace('DEPLOYMENT_LOCKS'),lockStub=locks.get(locks.idFromName('deployment-account/v1/'+'a'.repeat(32)));
    const next=nextTask();
    await lockStub.claim('2'.repeat(64),next,'a'.repeat(32),'other/repo/second',['d1:two'],'c'.repeat(64));
    await lockStub.release(next);
  }finally{await f.close();}
  const b=await connectedFixture({TEST_DENY_FULL_TASK_INDEX:'yes'});try{
    const plan=await b.preview();await b.submit(plan);
    const permit=await (await b.machine()).json();
    b.receipt(permit);
    const ns=await b.f.mf.getDurableObjectNamespace('CONNECTED_TASKS'),stub=ns.get(ns.idFromName('connected/v1/'+plan.taskId));
    const scheduled=await stub.runScheduledAlarm();
    assert.ok(typeof scheduled==='number'&&scheduled>0,'permit schedules DO alarm');
    assert.equal((await b.api('state',{taskId:plan.taskId})).json().job.status,'succeeded');
  }finally{await b.f.close();}
});

test('v3 checkpoint survives interruption, is authenticated and ordered, and cannot settle or reopen the task',async()=>{
  const {f,state,preview,submit,machine,api,token,receipt}=await connectedFixture();try{
    state.manifest={...manifest,schemaVersion:3,actions:{...manifest.actions,preview:{timeoutSeconds:60},'destroy-preview':{timeoutSeconds:60}}};
    const plan=await preview(),taskId=plan.taskId;assert.equal((await submit(plan)).status,200);
    const first={sequence:1,id:'database-migration',status:'started',effects:'POSSIBLE',resources:[{key:'resource-database',versionDigest:'1'.repeat(64)}]};
    let permitId='1'.repeat(64);
    const send=(event,patch={},claims={})=>machine('checkpoint',{headers:{authorization:`Bearer ${token(claims)}`,'content-type':'application/json'},
      body:JSON.stringify({taskId,requestDigest:state.digest,permitId,event,...patch})});
    assert.equal((await send(first)).status,403);
    const permit=await (await machine()).json();permitId=permit.permitId;
    assert.equal(permit.checkpointEndpoint,'https://runner.example.invalid/sba/v2/checkpoint');
    for(const patch of [{permitId:'2'.repeat(64)},{requestDigest:'3'.repeat(64)},{taskId:nextTask()},{extra:true}])assert.equal((await send(first,patch)).status,403);
    for(const claims of [{run_id:'789'},{run_attempt:'2'}])assert.equal((await send(first,{},claims)).status,403);
    for(const patch of [{sequence:2},{status:'succeeded'},{id:'bad data'},{effects:'COMMITTED'},{message:'private'},
      {resources:[]},{resources:[{key:'target-99',versionDigest:'1'.repeat(64)}]}])assert.equal((await send({...first,...patch})).status,403);
    const acks=await Promise.all([send(first),send(first)]);
    for(const ack of acks)assert.deepEqual(await ack.json(),{sequence:1});
    assert.equal((await send({...first,id:'conflict'})).status,403);
    await f.restart();
    const interrupted=await api('state',{taskId});assert.equal(interrupted.status,200,interrupted.text);
    const {checkpoints,job}=interrupted.json();assert.equal(job.status,'running');assert.equal(job.result,null);
    assert.equal(checkpoints.binding.instanceId,taskId);assert.equal(checkpoints.binding.sourceSha,state.request.sourceSha);
    assert.equal(checkpoints.binding.planDigest,plan.plan.digest);assert.equal(checkpoints.binding.runId,456);
    assert.match(checkpoints.binding.inventoryDigest,/^[a-f0-9]{64}$/);
    assert.deepEqual(checkpoints.events.map(row=>row.event),[first]);assert.ok(!interrupted.text.includes(permitId));
    assert.equal((await machine()).status,403);
    const completed={...first,sequence:2,status:'succeeded',effects:'COMMITTED',resources:[{key:'resource-database',versionDigest:'2'.repeat(64)}]};
    assert.equal((await send({...completed,resources:[{key:'target-0',versionDigest:'2'.repeat(64)}]})).status,403);
    assert.equal((await send(completed)).status,200);
    const last={...first,id:'worker-publish',sequence:3,resources:[{key:'target-0',versionDigest:'3'.repeat(64)}]};
    assert.equal((await send(last)).status,200);
    receipt(permit,'unknown');const final=(await api('reconcile',{taskId})).json();
    assert.equal(final.job.status,'unknown');assert.deepEqual(final.checkpoints.events.map(row=>row.event),[first,completed,last]);
    assert.equal((await send({...last,sequence:4,status:'unknown'})).status,403);
    assert.equal((await api('state',{taskId})).json().job.status,'unknown');assert.equal(state.dispatches,1);
  }finally{await f.close();}
});
