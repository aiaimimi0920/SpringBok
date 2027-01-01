import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionsFixture } from './connections-fixture.mjs';
import { accountFixture, iap } from '../iap-fixture.mjs';
import { releaseFixture, sourceApp, manifestFixture } from './ssh-release-fixture.mjs';

const endpoint = { name:'Demo', host:'vps.example.org', port:22, username:'deploy', fingerprint:'SHA256:'+'B'.repeat(43) };
const credentials = { management:crypto.randomUUID(), apiKey:crypto.randomUUID() };
const image = 'sha256:'+'4'.repeat(64), image2 = 'sha256:'+'5'.repeat(64);
async function setup(t) {
  const { f, state } = await connectionsFixture({ ENABLE_SSH_PUSH:'yes', TEST_SSH:'yes',
    VPS_HTTP_APPS:JSON.stringify([sourceApp,{ id:'demo-http',repository:'ghcr.io/example/app',containerPort:8080 }]) });
  t.after(() => f.close());
  const token = f.jwt(), { csrf, ownerId } = (await f.call('/api/admin/state',{token})).json();
  const stub = async () => { const ns = await f.mf.getDurableObjectNamespace('CONNECTIONS'); return ns.get(ns.idFromName(`connections/v1/${ownerId}`)); };
  async function call(op='', body, status=200, extra={}) {
    const result = await f.call('/api/admin/ssh'+op, { token, headers:{ 'x-csrf-token':csrf }, body, ...extra });
    assert.equal(result.status,status,`${op}: ${result.text}`);
    for (const value of [...Object.values(credentials),'PRIVATE KEY','"sealed"','gserviceaccount.com','serviceAccount']) assert.ok(!result.text.includes(value));
    return result.json();
  }
  const host = await call('/generate',endpoint);
  assert.match(host.publicKey,/^ssh-ed25519 /); assert.equal(host.status,'pending');
  const draft = (patch={}) => ({ connection:host.id, project:'sb-demo', port:4200, app:'gateway-standalone',
    action:'install', image, taskId:crypto.randomUUID(), ...patch });
  await call('/preview',draft(),409);
  await call('/verify',{id:host.id,revision:1});
  const preview = async patch => { const {owner,...data}=await call('/preview',draft(patch)); return { ...data,credentials:data.plan.action==='install' && data.plan.profile.service==='gateway'?credentials:null }; };
  return { f, state, call, stub, host, draft, preview, ownerId };
}

test('SSH uses a separate owner timer; stale alarms and duplicate wakes cannot dispatch twice', async t => {
  const { f, call, stub, preview, ownerId } = await setup(t);
  const ns = await f.mf.getDurableObjectNamespace('CONNECTIONS');
  const timer = ns.get(ns.idFromName(`ssh-wake/v1/${ownerId}`)), vault = await stub();
  await assert.rejects(vault.armSsh(ownerId));
  await assert.rejects(timer.armSsh('0'.repeat(64)));
  const input = await preview(); await call('/submit', input);
  assert.equal(await vault.alarmAt(), null);
  const due = await timer.alarmAt(); assert.ok(due);
  await vault.fireAlarm(); // A legacy vault alarm only forwards the wake-up.
  assert.equal(await timer.alarmAt(), due);
  assert.equal((await call()).tasks[0].status, 'queued');
  await call('/cancel', { taskId: input.plan.taskId }); await timer.fireAlarm();
  assert.equal((await call()).tasks[0].status, 'cancelled');
  const next = await preview(); await call('/submit', next);
  await assert.rejects(vault.executeQueuedSsh('0'.repeat(64)));
  await Promise.all([timer.fireAlarm(), timer.fireAlarm()]);
  await timer.fireAlarm();
  assert.equal((await call()).tasks[0].status, 'healthy');
  assert.equal(await vault.alarmAt(), null);
});

test('real SSH alarm re-arms itself while collecting a disconnected job', async t => {
  const { f, call, preview, ownerId, stub } = await setup(t);
  const ns = await f.mf.getDurableObjectNamespace('CONNECTIONS');
  const timer = ns.get(ns.idFromName(`ssh-wake/v1/${ownerId}`));
  await call('/submit',await preview({project:'sb-disconnected'}));
  const expectAfter = async (due, status) => {
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,due-Date.now())+300));
    for (let i=0;i<10;i++) {
      if ((await call()).tasks[0].status === status) return;
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    assert.fail(`SSH alarm did not reach ${status}`);
  };
  const first = await timer.alarmAt();
  await expectAfter(first,'executing');
  const next = await timer.alarmAt();
  assert.ok(next>first);
  await expectAfter(next,'healthy');
  assert.equal(await (await stub()).dispatchCount(),1);
});

test('SSH dispatch survives lost acknowledgement and vault restart; reads cannot repeat or release a write', async t => {
  const { f, call, stub, preview, ownerId } = await setup(t);
  const input = await preview({project:'sb-disconnected'});
  await call('/submit',input);
  await (await stub()).executeQueuedSsh(ownerId);
  assert.equal((await call()).tasks[0].status,'executing');
  assert.equal((await (await stub()).rawPush())[1][0].sealed,null);
  await f.restart();
  const vault = await stub();
  await Promise.all([vault.runPush(),vault.runPush()]);
  assert.equal((await call()).tasks[0].status,'healthy');
  assert.equal(await vault.dispatchCount(),1);
  for (const project of ['sb-unbound','sb-pending','sb-lost']) {
    const ticket = await preview({project}); await call('/submit',ticket); await vault.runPush();
    if (project !== 'sb-unbound') {
      assert.equal((await call()).tasks[0].status,'executing');
      await vault.expirePush(); await vault.runPush();
    }
    assert.equal((await call()).tasks[0].status,'unknown');
    assert.equal((await call()).tasks[0].code,'SSH_UNCONFIRMED');
  }
  assert.equal(await vault.dispatchCount(),4);
});

test('SSH repository declarations pin source, port and exact bytes; later maintenance remains offline', async t => {
  const { call, stub, preview, draft, state } = await setup(t), github = manifestFixture(state);
  const app = sourceApp.id, choice = { app, commit:github.commit, image:null };
  for (const patch of [{commit:'main'},{image},{app:'demo-http'},{commit:undefined},{app:'gateway-standalone'}]) {
    await call('/preview',draft({...choice,...patch}),409);
  }
  await call('/preview',draft({app}),409);
  assert.equal(github.requests.length,0);
  const first = await preview(choice);
  assert.equal(first.plan.profile.containerPort,8080); assert.equal(first.plan.image,github.value.image);
  assert.match(first.plan.manifest.checksum,/^sha256:[a-f0-9]{64}$/);
  await call('/submit',{...first,plan:{...first.plan,manifest:undefined}},409);
  const run = async ticket => { await call('/submit',ticket); await (await stub()).runPush(); };
  github.text = JSON.stringify(github.value)+'\n'; await run(first);
  assert.equal((await call()).tasks[0].status,'rejected');
  delete github.text; await run(await preview(choice));
  assert.equal((await call()).instances[0].image,github.value.image);
  const original = github.value.image;
  github.value.image=image2; github.value.containerPort=9999;
  await call('/preview',draft({...choice,action:'update'}),409);
  github.value.containerPort=8080; await run(await preview({...choice,action:'update'}));
  const n = github.requests.length; github.text = 'unavailable';
  await run(await preview({app,action:'verify',image:image2}));
  await run(await preview({app,action:'rollback',image:original}));
  assert.equal((await call()).instances[0].image,original); assert.equal(github.requests.length,n);
  assert.equal(await (await stub()).dispatchCount(),4);
  for (const r of github.requests) assert.ok(!r.headers.has('authorization') && !r.headers.has('cookie'));
});

test('Gateway release previews pin a verified digest and commit; history survives offline checks and rollback', async t => {
  const { f,state,call,stub,draft,preview } = await setup(t), github = releaseFixture(state);
  const run = async data => { await call('/submit',data); await (await stub()).runPush(); };
  await call('/releases',{head:null},403,{headers:{}});
  await call('/releases',{head:null,repository:'other'},409);
  assert.equal(github.requests.length,0);
  const { releases,current } = await call('/releases',{head:null});
  assert.equal(current,null); assert.deepEqual(releases.map(r => r.tag),['V1.10.0','V1.2.0']);
  const release = releases[0], choice = { image:null,release };
  for (const patch of [{image},{release:null},{release:{...release,tag:'latest'}},{app:'demo-http'},
    {release:{...release,commit:'d'.repeat(40)}},{release:{...release,url:'fake'}},{project:'sb-malformed'}]) {
    await call('/preview',draft({...choice,...patch}),409);
  }
  const rejected = async (patch,code) => assert.deepEqual(await call('/preview',draft({...choice,...patch}),409),
    {error:'ssh-preflight-failed',code});
  github.commit = 'c'.repeat(40); await rejected({},'RELEASE_CHECK_FAILED'); github.commit = release.commit;
  await rejected({project:'sb-private'},'REGISTRY_INSPECT_FAILED');
  const first = await preview(choice);
  assert.equal(first.plan.image,image2); assert.deepEqual(first.plan.release,release);
  for (const patch of [{image},{release:releases[1]},{release:undefined}]) {
    await call('/submit',{...first,plan:{...first.plan,...patch}},409);
  }
  assert.equal((await call()).tasks.length,0);
  const initial = await preview(); await run(initial);
  const head = initial.plan.taskId;
  assert.equal((await call('/releases',{head})).current,'V1.2.0');
  const token = f.jwt({sub:'other'}), {csrf} = (await f.call('/api/admin/state',{token})).json();
  await call('/releases',{head},409,{token,headers:{'x-csrf-token':csrf}});
  for (const action of ['verify','rollback','rotate-api']) await call('/preview',draft({...choice,action}),409);
  const update = await preview({...choice,action:'update'});
  github.rows = []; await rejected({action:'update'},'RELEASE_CHECK_FAILED');
  const count = github.requests.length;
  await run(update); await call('/releases',{head},409);
  await run(await preview({action:'verify',image:image2}));
  assert.equal((await call()).instances[0].versions[image2],release.tag);
  await run(await preview({action:'rollback'}));
  assert.equal((await call()).instances[0].image,image);
  assert.equal(github.requests.length,count);
  for (const request of github.requests) {
    assert.equal(request.method,'GET'); assert.equal(request.headers.get('authorization'),null);
    assert.equal(request.headers.get('cookie'),null);
  }
});

test('Gateway API key actions require owned current image, sealed single key and explicit auth proof', async t => {
  const {call,stub,draft,preview} = await setup(t);
  const run = async data => { await call('/submit',data); await (await stub()).runPush(); };
  const project = 'sb-incomplete', rotate = { project, action:'rotate-api' };
  await call('/preview',draft(rotate),409);
  const web = { project:'sb-web', app:'demo-http' };
  await run(await preview(web));
  for (const action of ['verify-api','rotate-api']) await call('/preview',draft({...web,action}),409);
  await run(await preview({project}));
  await call('/preview',draft({...rotate,image:image2}),409);
  await call('/preview',draft({...rotate,apiKey:credentials.apiKey}),409);
  const verify = await preview({ project,action:'verify-api' });
  await call('/submit',{...verify,credentials},409);
  await run(verify);
  assert.equal((await call()).tasks[0].status,'healthy');
  const change = await preview(rotate), apiKey = crypto.randomUUID();
  for (const invalid of [null,credentials,{apiKey:'short'},{apiKey:apiKey+'\nX=1'},{apiKey,env:{}}]) {
    await call('/submit',{...change,credentials:invalid},409);
  }
  const submit = { ...change,credentials:{apiKey} };
  await call('/submit',submit,403,{headers:{}});
  await call('/submit',submit);
  const raw = async () => (await (await stub()).rawPush())[1].find(t => t.id === change.plan.taskId);
  const queued = await raw(); assert.ok(queued.sealed && !JSON.stringify(queued).includes(apiKey));
  await (await stub()).runPush();
  assert.equal((await raw()).sealed,null);
  assert.equal((await call()).tasks[0].status,'unknown');
  await call('/preview',draft(rotate),409);
  await call('/reconcile',{taskId:change.plan.taskId});
  const state = await call(); assert.ok(!JSON.stringify(state).includes(apiKey));
  assert.equal(state.tasks[0].status,'healthy');
  assert.equal(state.tasks[0].plan.instance,verify.plan.instance);
  await call('/submit',submit); await (await stub()).runPush();
  assert.equal((await call()).tasks[0].status,'healthy');
});

test('Gateway persistent objects require owned current image, no credentials and verified storage receipt', async t => {
  const {call,stub,draft,preview} = await setup(t);
  const run = async data => { await call('/submit',data); await (await stub()).runPush(); };
  const action = 'persist-objects', project='sb-storage-unknown';
  await call('/preview',draft({action,project}),409);
  await run(await preview({app:'demo-http',project:'sb-web'}));
  await call('/preview',draft({action,app:'demo-http',project:'sb-web'}),409);
  await run(await preview({project}));
  await call('/preview',draft({action,project,image:image2}),409);
  const change = await preview({action,project});
  await call('/submit',{...change,credentials},409);
  await run(change);
  assert.equal((await call()).tasks[0].status,'unknown');
  await call('/preview',draft({action,project}),409);
  await call('/reconcile',{taskId:change.plan.taskId});
  assert.equal((await call()).tasks[0].status,'healthy');
  await call('/submit',change); await (await stub()).runPush();
  assert.equal((await call()).tasks[0].status,'healthy');
});

test('Gateway public origin is explicit HTTPS only, pinned to current managed image and verified receipt', async t => {
  const {call,stub,draft,preview} = await setup(t);
  const run = async data => { await call('/submit',data); await (await stub()).runPush(); };
  const action='set-public-base-url', project='sb-origin-unknown', publicBaseUrl='https://gateway.example.org';
  await call('/preview',draft({action,project,publicBaseUrl}),409);
  await run(await preview({project}));
  for (const value of ['http://gateway.example.org','https://gateway.example.org/v1','https://a.example.org?x=1','https://user@a.example.org','https://127.0.0.1','https://a.example.org\nX=1']) {
    await call('/preview',draft({action,project,publicBaseUrl:value}),409);
  }
  await call('/preview',draft({action,project,publicBaseUrl,image:image2}),409);
  const change=await preview({action,project,publicBaseUrl});
  assert.equal(change.plan.publicBaseUrl,publicBaseUrl);
  await call('/submit',{...change,plan:{...change.plan,publicBaseUrl:'https://other.example.org'}},409);
  await call('/submit',{...change,credentials},409);
  await run(change);
  assert.equal((await call()).tasks[0].status,'unknown');
  await call('/preview',draft({action,project,publicBaseUrl}),409);
  await call('/reconcile',{taskId:change.plan.taskId}); assert.equal((await call()).tasks[0].status,'healthy');
});

test('Gateway body limit ties a closed profile to the original image, confirmation and receipt', async t => {
  const {call,stub,draft,preview} = await setup(t);
  const run = async data => { await call('/submit',data); await (await stub()).runPush(); };
  const project='sb-limits-unknown', change={project,action:'set-request-body-limits',responsesMiB:128};
  await call('/preview',draft(change),409);
  await run(await preview({app:'demo-http',project:'sb-web'}));
  await call('/preview',draft({...change,app:'demo-http',project:'sb-web'}),409);
  await run(await preview({project}));
  for (const responsesMiB of [undefined,null,true,'128',0,49,51,128.5,129]) {
    await call('/preview',draft({...change,responsesMiB}),409);
  }
  for (const patch of [{image:image2},{action:'verify'},{env:{}},{port:4201}]) {
    await call('/preview',draft({...change,...patch}),409);
  }
  const apply=await preview(change);
  assert.equal(apply.plan.responsesMiB,128);
  await call('/submit',{...apply,plan:{...apply.plan,responsesMiB:50}},409);
  await call('/submit',{...apply,credentials},409);
  await run(apply);
  assert.equal((await call()).tasks[0].status,'unknown');
  await call('/preview',draft(change),409);
  await call('/reconcile',{taskId:apply.plan.taskId});
  assert.equal((await call()).tasks[0].status,'healthy');
  await run(await preview({...change,responsesMiB:50}));
  assert.equal((await call()).tasks[0].status,'healthy');
});

test('IAP target isolation, encrypted identity, rotation CAS and deployment after restart', async t => {
  const { f,call,stub,preview } = await setup(t);
  const { account } = await accountFixture();
  const { host, ...common } = endpoint;
  const input = { ...common, iap, serviceAccount:account };
  for (const patch of [{host},{port:2222},{iap:{...iap,project:'../fake'}},{iap:{...iap,zone:'bad'}},
    {iap:{...iap,instance:'a/b'}},{iap:{...iap,interface:'nic1'}},{serviceAccount:undefined}]) {
    await call('/generate',{...input,...patch},409);
  }
  await call('/generate',{...endpoint,serviceAccount:account},409);
  await call('/generate',input,403,{headers:{}});
  const row = await call('/generate',input);
  assert.deepEqual(row.iap,iap); assert.equal(row.host,undefined);
  await call('/generate',input,409);
  await f.restart();
  const ref = { id:row.id,revision:1 };
  await call('/verify',ref);
  const pending = await preview({connection:row.id});
  ref.revision = 2;
  await call('/rotate',ref,409);
  await call('/rotate',{...ref,serviceAccount:{...account,private_key_id:'b'.repeat(40)}},409);
  const next = await call('/rotate',{...ref,serviceAccount:{...account,private_key_id:'c'.repeat(40)}});
  assert.equal(next.publicKey,row.publicKey); assert.equal(next.revision,3);
  await call('/submit',pending,409);
  await call('/submit',await preview({connection:row.id})); await (await stub()).runPush();
  assert.equal((await call()).instances[0].connection,row.id);
  const raw = JSON.stringify(await (await stub()).rawPush());
  for (const value of [account.client_email,'PRIVATE KEY','private_key_id','serviceAccount']) assert.ok(!raw.includes(value));
  const rotated = await call('/rotate',{id:row.id,revision:3,credential:{privateKey:'-----BEGIN PRIVATE KEY-----',passphrase:''}});
  assert.equal(rotated.publicKey,null);
  await call('/disable',{id:row.id,revision:4});
});

test('SSH owner, CSRF, key rotation, plan binding, collisions and no adoption', async t => {
  const {f,call,host,draft,preview}=await setup(t);
  await call('/generate',endpoint,403,{headers:{}});
  await call('/generate',{...endpoint,host:'127.0.0.1'},409);
  await call('/generate',{...endpoint,username:'root'},409);
  await call('/preview',draft({project:'sb-conflict'}),409);
  for(const patch of [{command:'id'},{action:'adopt'},{action:'update'},{project:'../demo'},{image:'latest'}]) await call('/preview',draft(patch),409);
  assert.deepEqual((await call('',undefined,200,{token:f.jwt({sub:'other'})})).hosts,[]);
  const plan=await preview();
  await call('/submit',{...plan,plan:{...plan.plan,port:3200}},409);
  await call('/submit',{...plan,credentials:{...credentials,apiKey:'x\nB=2'}},409);
  await call('/rotate',{id:host.id,revision:2,credential:{privateKey:'-----BEGIN PRIVATE KEY-----',passphrase:'bad'}},409);
  assert.equal((await call()).hosts[0].revision,2);
  await call('/disable',{id:host.id,revision:2}); await call('/submit',plan,409);
});

test('SSH abort requires a bound completed failure and fresh baseline; never trusts arbitrary diagnostics', async t => {
  const { f,call,stub,preview,draft } = await setup(t);
  assert.equal((await call('/preview',draft({project:'sb-drift'}),409)).code,'ENV_CHECKSUM_DRIFT');
  const run = async input => {
    const ticket = await preview(input);
    await call('/submit',ticket); await (await stub()).runPush();
    return { taskId:ticket.plan.taskId, revision:ticket.plan.revision };
  };
  for (const project of ['sb-injected','sb-unbound','sb-timeout','sb-wrong']) {
    const ref = await run({project});
    const task = (await call()).tasks[0];
    assert.equal(task.status,'unknown');
    assert.ok(!JSON.stringify(task).includes('private diagnostic'));
    if (project !== 'sb-wrong') assert.equal(task.canAbort,undefined);
    await call('/abort',ref,409);
  }
  const project = 'sb-failed', ref = await run({project});
  await f.restart();
  assert.equal((await call()).tasks[0].code,'COMPOSE_EXIT');
  await call('/abort',ref,403,{headers:{}});
  await call('/abort',{...ref,revision:ref.revision+1},409);
  await call('/preview',draft({project}),409);
  assert.equal((await call('/abort',ref)).status,'aborted');
  await call('/abort',ref,409); await call('/reconcile',{taskId:ref.taskId},409);
  assert.equal((await preview({project})).plan.latest,ref.taskId);
  const original = await run({project:'sb-original'});
  const failed = await run({project:'sb-original',action:'update',image:image2});
  await call('/abort',failed); await (await stub()).runPush();
  const snapshot = await call();
  assert.equal(snapshot.instances[0].taskId,original.taskId);
  assert.equal(snapshot.tasks[0].status,'aborted'); assert.ok(snapshot.tasks[0].resolved);
  assert.equal((await preview({project:'sb-original',action:'verify'})).plan.head,original.taskId);
});

test('SSH durable creation, CAS, encrypted inputs, exact history rollback and unknown reconciliation without replay', async t => {
  const {f,call,stub,draft,preview}=await setup(t);
  const submit = async data => { await call('/submit',data); await (await stub()).runPush(); };
  const a=await preview(), b=await preview();
  await call('/submit',a); await call('/submit',a); await call('/submit',b,409);
  const raw=JSON.stringify(await (await stub()).rawPush());
  assert.ok(!raw.includes(credentials.apiKey) && !raw.includes('PRIVATE KEY'));
  await (await stub()).runPush(); await (await stub()).runPush(); await f.restart();
  assert.equal((await call()).instances[0].image,image);
  await call('/preview',draft(),409); await call('/submit',b,409);
  await submit(await preview({action:'update',image:image2}));
  await call('/preview',draft({action:'rollback',image:'sha256:'+'1'.repeat(64)}),409);
  await submit(await preview({action:'rollback'}));
  await submit(await preview({action:'restart'})); await submit(await preview({action:'verify'}));
  const lost=await preview({project:'sb-lost'}); await submit(lost); await call('/submit',lost);
  await (await stub()).expirePush(); await (await stub()).runPush();
  assert.equal((await call()).tasks[0].status,'unknown');
  await call('/preview',draft({project:'sb-lost'}),409);
  await call('/reconcile',{taskId:lost.plan.taskId});
  assert.equal((await call()).instances.length,2);
  const cancel=await preview({project:'sb-cancel'}); await call('/submit',cancel);
  await call('/cancel',{taskId:cancel.plan.taskId}); await (await stub()).runPush();
  assert.equal((await call()).tasks[0].status,'cancelled');
});
