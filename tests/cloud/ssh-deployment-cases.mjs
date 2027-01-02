import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionsFixture } from './connections-fixture.mjs';
import { releaseFixture, sourceApp, manifestFixture } from './ssh-release-fixture.mjs';
import { flags, provision, ref, ticket } from './ssh-key-client.mjs';
import { accountFixture, iap } from '../iap-fixture.mjs';
import { parseManifest } from '../../cloud/ssh-manifest.mjs';

const endpoint = { name:'Private host',host:'ssh.example.invalid',port:22,username:'deploy',fingerprint:'SHA256:'+'B'.repeat(43) };
const credentials = { management:crypto.randomUUID(),apiKey:crypto.randomUUID() };
const image = 'sha256:'+'1'.repeat(64), next = 'sha256:'+'5'.repeat(64);
const artifact = { tag:'V1.2.0',commit:'a'.repeat(40) };
const initial = { action:'install',instanceId:null,previousTaskId:null,image,artifact };
const head = p => ({ instanceId:p.instanceId,previousTaskId:p.taskId });
async function setup(t,project='sb-test',connection=endpoint) {
  const { f,state } = await connectionsFixture({ ...flags,TEST_SSH:'yes',VPS_HTTP_APPS:JSON.stringify([sourceApp]) });
  t.after(() => f.close());
  const x = await provision(f,connection);
  const target = { connection:x.host.id,project,port:4200,app:'gateway-standalone' };
  const start = async (targets=[target]) => { await x.configure(targets); return x.call('/session'); };
  const run = async (preview,values=null) => {
    const result = await x.call('submit',ticket(preview,values));
    assert.deepEqual(ref(result),ref(preview));
    await (await x.vault()).runPush();
    return x.call('state',ref(preview));
  };
  return { ...x,f,state,target,start,run };
}

test('deployment SSH requires an exact owner grant and leaves Access, cloud, management and node routes separate',async t => {
  const { call,configure,target,start,f } = await setup(t);
  await configure(undefined); assert.ok(!(await call('/session')).capabilities);
  await call('services',undefined,403);
  for (const bad of [[],[target,target],[{...target,host:'private'}],[{...target,connection:'*'}],[{...target,port:22}],true]) {
    await configure(bad); await call('/session',undefined,403);
  }
  const session = await start(); assert.ok(session.capabilities.sshCompose.includes('verify'));
  await call('services',undefined,401,{authorization:'Bearer sbk_'+'a'.repeat(64)});
  await call('services',undefined,401,{authorization:'Bearer sbm_'+'b'.repeat(64)});
  await call('services',undefined,403,{cookie:'test=1'});
  await call('plan',{},403,{'x-csrf-token':'bad'}); await call('plan',{},403,{origin:'https://other.invalid'});
  for (const route of ['add','disable','rotate','generate','abort','cancel','exec','files','preview','/admin/ssh','/nodes/vps']) await call(route,{},403);
  const index = await call('services');
  assert.deepEqual(index.connections,[{connection:target.connection,revision:2,status:'ready',transport:'direct'}]);
  assert.equal(index.services[0].current,null); assert.equal(index.channel,'ssh-compose');
  assert.ok(!JSON.stringify(index).includes(endpoint.name));
  for (const patch of [{connection:crypto.randomUUID()},{app:sourceApp.id},{port:4201},{project:'sb-other'},{owner:'other'},
    {command:'id'},{action:'rotate-api'},{action:'restart'},{instanceId:'dc-'+'1'.repeat(32)},{artifact:undefined},{image:'latest'}]) {
    await call('plan',{...target,...initial,...patch},409);
  }
  const plan = await call('plan',{...target,...initial});
  await configure([target],{ ownerActor:'1'.repeat(64) }); await call('/session');
  assert.deepEqual((await call('services')).services,[]);
  await call('plan',{...target,...initial},409); await call('submit',ticket(plan,credentials),409);
  await call('state',ref(plan),409);
  f.bindings.ENABLE_SSH_PUSH='no'; await start(); await call('services',undefined,503);
});

test('deployment SSH never exposes a cancelled install on a different granted port through plan.latest',async t => {
  const { call,target,start,admin } = await setup(t);
  await start();
  const plan = await call('plan',{...target,...initial});
  await call('submit',ticket(plan,credentials));
  await admin('/cancel',{taskId:plan.taskId});
  const shifted = { ...target,port:target.port+1 };
  await start([shifted]);
  assert.equal((await call('services')).services[0].latest,null);
  await call('state',ref(plan),409);
  await call('plan',{...shifted,...initial},409);
  await start();
  assert.equal((await call('plan',{...target,...initial})).plan.latest,plan.taskId);
});

test('Gateway release reads use only the server GitHub credential, including fresh tag checks before signing',async t => {
  const { call,target,start,state,run,vault } = await setup(t);
  const github = releaseFixture(state), provider = state.provider;
  let blocked = false;
  state.provider = async (request,context) => {
    if (new URL(request.url).hostname !== 'api.github.com') return provider(request,context);
    if (blocked || !request.headers.has('authorization')) return new Response('limit',{status:403});
    return provider(request,context);
  };
  await start();
  const fresh = { ...target,instanceId:null,previousTaskId:null };
  const { releases } = await call('releases',fresh);
  const install = await call('plan',{...target,...initial});
  await run(install,credentials);
  const base = { ...target,...head(install) };
  assert.equal((await call('releases',base)).current,artifact.tag);
  const draft = { ...base,action:'update',image:null,release:releases[0] };
  assert.equal((await call('plan',draft)).plan.image,next);
  const root = 'https://api.github.com/repos/aiaimimi0920/Gateway/';
  assert.deepEqual(github.requests.map(r=>r.url),[...Array(3).fill(root+'releases?per_page=20'),root+'commits/refs/tags/V1.10.0']);
  for (const request of github.requests) {
    assert.equal(request.method,'GET');
    assert.equal(request.headers.get('authorization'),'Bearer '+flags.SBA_GITHUB_TOKEN);
    assert.ok(!request.headers.has('cookie') && !request.headers.has('x-csrf-token'));
  }
  blocked = true;
  await call('releases',base,409);
  assert.deepEqual(await call('plan',draft,409),{error:'ssh-preflight-failed',code:'RELEASE_CHECK_FAILED'});
  assert.ok(!JSON.stringify(await (await vault()).rawPush()).includes(flags.SBA_GITHUB_TOKEN));
});

test('deployment SSH uses short server-bound tickets, exact parents, atomic admission and historical rollback',async t => {
  const { call,target,start,run,vault,state,key } = await setup(t);
  releaseFixture(state); await start();
  const install = await call('plan',{...target,...initial});
  const body = ticket(install,credentials);
  for (const patch of [{ expiresAt:1 },{ expiresAt:Date.now()+150000 },{confirmation:'0'.repeat(64)},
    {plan:{...install.plan,image:next}},{plan:{...install.plan,instance:crypto.randomUUID()}},
    {credentials:{...credentials,apiKey:key}},{credentials:{...credentials,privateKey:'bad'}}]) await call('submit',{...body,...patch},409);
  await start([target,{...target,project:'sb-another'}]); await call('submit',body,409);
  await start();
  await Promise.all([call('submit',body),call('submit',body)]);
  const db = await vault(); assert.equal((await db.rawPush())[1].length,1);
  for (const s of [key,...Object.values(credentials)]) assert.ok(!JSON.stringify(await db.rawPush()).includes(s));
  await db.runPush(); assert.equal(await db.dispatchCount(),1);
  assert.equal((await call('submit',body)).status,'healthy');
  const base = { ...target,...head(install) };
  assert.equal((await call('versions',base)).version,artifact.tag);
  const release = (await call('releases',base)).releases[0];
  const update = { ...base,action:'update',image:null,release };
  for (const bad of [{instanceId:crypto.randomUUID()},{previousTaskId:crypto.randomUUID()}]) {
    await call('plan',{...update,...bad},409); await call('versions',{...base,...bad},409);
  }
  const a = await call('plan',update), b = await call('plan',update);
  assert.equal(a.plan.image,next);
  await call('submit',ticket(a)); await call('submit',ticket(b),409);
  await db.runPush(); await call('submit',ticket(b),409);
  assert.equal((await call('state',ref(a))).sourceCommit,release.commit);
  await call('state',{...ref(a),previousTaskId:null},409);
  await call('reconcile',{...ref(a),instanceId:crypto.randomUUID()},409);
  await call('plan',update,409);
  const verification = await call('verify',{ ...target,...head(a),action:'verify',image:next });
  assert.equal((await run(verification)).version,release.tag);
  const rollback = { ...target,...head(verification),action:'rollback',image };
  await call('plan',{...rollback,image:'sha256:'+'9'.repeat(64)},409);
  assert.equal((await run(await call('plan',rollback))).version,artifact.tag);
  const service = (await call('services')).services[0];
  assert.equal(service.instanceId,install.taskId); assert.equal(service.current.image,image);
  assert.equal(service.current.health,'healthy'); assert.equal(await db.dispatchCount(),4);
});

test('deployment SSH discovers an existing IAP Gateway created via Access without exposing host or Google identity',async t => {
  const { account } = await accountFixture();
  const { host:ignored,...base } = endpoint;
  const { admin,start,call,vault,target } = await setup(t,'sb-deployed',{...base,iap,serviceAccount:account});
  const install = await admin('/preview',{...target,taskId:crypto.randomUUID(),action:'install',image});
  await admin('/submit',ticket(install,credentials)); await (await vault()).runPush();
  await start();
  const index = await call('services'), service = index.services[0];
  assert.equal(index.connections[0].transport,'iap');
  for (const value of [account.client_email,account.private_key_id,iap.instance,iap.project]) assert.ok(!JSON.stringify(index).includes(value));
  assert.equal(service.instanceId,install.plan.taskId); assert.equal(service.current.version,null);
  const version = await call('versions',{...target,...head(service.current)});
  assert.equal(version.image,image); assert.equal(version.sourceCommit,artifact.commit);
  await start([{...target,project:'sb-other'}]);
  assert.equal((await call('services')).services[0].current,null);
  await call('state',ref(service.current),409); await call('reconcile',ref(service.current),409);
});

test('deployment SSH unknown receipt survives restart and reconciles once without replay',async t => {
  const { start,call,vault,run,target,f } = await setup(t,'sb-lost'); await start();
  const plan = await call('plan',{...target,...initial});
  assert.equal((await run(plan,credentials)).status,'executing');
  await (await vault()).expirePush(); await (await vault()).runPush(); await f.restart();
  assert.equal((await call('state',ref(plan))).status,'unknown');
  await call('plan',{...target,...initial},409);
  assert.equal((await call('reconcile',ref(plan))).status,'healthy');
  assert.equal((await call('reconcile',ref(plan))).status,'healthy'); assert.equal(await (await vault()).dispatchCount(),1);
});

test('deployment SSH binds approved public manifest bytes and commit without accepting raw Compose',async t => {
  const { start,call,run,target,state } = await setup(t);
  const app = {...target,app:sourceApp.id}; await start([app]);
  const manifest = manifestFixture(state);
  const draft = { ...app,action:'install',instanceId:null,previousTaskId:null,commit:manifest.commit,image:null };
  await call('plan',{...draft,commit:'main'},409); await call('plan',{...draft,compose:'unsafe'},409);
  const planned = await call('plan',draft); assert.equal(planned.plan.image,manifest.value.image);
  assert.equal((await run(planned)).sourceCommit,manifest.commit);
});

const config = {version:2,contentEncoding:true,expectedHash:image,commit:artifact.commit};
async function managed(t,project) {
  const x = await setup(t,project);
  const {start,call,target,run,admin} = x;
  assert.ok((await start()).capabilities.sshNginx.includes('nginx'));
  const install = await call('plan',{...target,...initial});
  await run(install,credentials);
  const base = {...target,...head(install)};
  const binding = {...head(install),revision:null,site:'gateway',versions:[1,2],baseline:next};
  await call('nginx',base,409);
  await call('nginx-binding',binding,403);
  await admin('/nginx-binding',{...binding,site:'../other'},409);
  const registered = (await admin('/nginx-binding',binding)).binding;
  await admin('/nginx-binding',binding,409);
  const draft = {...base,action:'nginx',image,nginx:config};
  return {...x,base,draft,binding:{...binding,revision:registered.revision}};
}

test('managed Nginx enforces admin enrollment, precise scope, fixed templates and revocable plans',async t => {
  const {call,admin,start,target,base,draft,binding,run,vault} = await managed(t);
  assert.equal((await call('services')).services[0].nginx,true);
  const current = await call('nginx',base);
  assert.equal(current.current.hash,image);
  await call('nginx',{...base,port:4201},409);
  await call('nginx',{...base,instanceId:crypto.randomUUID()},409);
  await call('nginx',{...base,path:'/etc/nginx'},409);
  for (const bad of [{version:3},{contentEncoding:false},{commit:'main'},{expectedHash:next},
    {site:'private'},{directive:'include x;'},{path:'../private'},{contentEncoding:'true'}]) {
    await call('plan',{...draft,nginx:{...config,...bad}},409);
  }
  await call('plan',{...draft,action:'rollback'},409);
  await call('plan',{...draft,action:'update',image:next,artifact,nginx:{...config,commit:'2'.repeat(40)}},409);
  const first = await call('plan',draft);
  assert.deepEqual(first.plan.nginx.before,current.current);
  assert.equal(first.plan.nginx.after.contentEncoding,true);
  await call('submit',{...ticket(first),expiresAt:1},409);
  await call('submit',{...ticket(first),plan:{...first.plan,nginx:{...first.plan.nginx,desired:{...config,version:1}}}},409);
  const changed = await admin('/nginx-binding',{...binding,versions:[1]});
  await call('submit',ticket(first),409); await call('plan',draft,409);
  await admin('/nginx-binding',{...binding,revision:changed.binding.revision});
  const a = await call('plan',draft), b = await call('plan',draft);
  await start([{...target,project:'sb-other'}]); await call('nginx',base,409); await call('submit',ticket(a),409);
  await start(); await call('submit',ticket(a)); await call('submit',ticket(b),409);
  const state = await run(a); assert.equal(state.nginx.effectiveHash,a.plan.nginx.after.hash);
  assert.equal(await (await vault()).dispatchCount(),2);
  await call('submit',ticket(b),409); await call('nginx',base,409);
  const verify = await call('verify',{...draft,...head(a),action:'verify',nginx:{...config,version:1,contentEncoding:false}});
  assert.equal((await run(verify)).status,'healthy');
});

test('joint update checks release and binding, records confirmed recovery without advancing the head',async t => {
  const {call,run,base,state,draft} = await managed(t,'sb-restore');
  releaseFixture(state);
  const release = (await call('releases',base)).releases[0];
  const update = await call('plan',{...draft,action:'update',image:null,release,nginx:{...config,commit:release.commit}});
  assert.equal(update.plan.image,next);
  const result = await run(update);
  assert.equal(result.status,'restored'); assert.equal(result.nginx.effectiveHash,image);
  assert.equal((await call('services')).services[0].previousTaskId,base.previousTaskId);
  assert.equal((await call('reconcile',ref(update))).status,'restored');
});

test('wrong effective Nginx hash leaves the task unknown and prevents replay',async t => {
  const {call,run,draft,vault} = await managed(t,'sb-bad-proof');
  const plan = await call('plan',draft);
  assert.equal((await run(plan)).status,'unknown');
  await call('plan',draft,409); await call('reconcile',ref(plan),409);
  assert.equal(await (await vault()).dispatchCount(),2);
});

test('schema 2 pins the reviewed Nginx settings and rejects extra directives and invalid versions',() => {
  const m = {schemaVersion:2,id:sourceApp.id,repository:sourceApp.repository,containerPort:8080,image,
    imageCommit:artifact.commit,nginx:{version:2,contentEncoding:true}};
  assert.throws(()=>parseManifest(JSON.stringify({...m,imageCommit:'main'}),sourceApp));
  assert.deepEqual(parseManifest(JSON.stringify(m),sourceApp),m);
  for (const nginx of [{...m.nginx,path:'other'},{version:1,contentEncoding:true},null,undefined]) {
    assert.throws(()=>parseManifest(JSON.stringify({...m,nginx}),sourceApp));
  }
});

test('manifest update binds declaration bytes separately from the OCI revision',async t => {
  const {start,call,admin,run,target,state} = await setup(t);
  const app = {...target,app:sourceApp.id}; await start([app]);
  const m = manifestFixture(state);
  const draft = {...app,action:'install',instanceId:null,previousTaskId:null,commit:m.commit,image:null};
  const install = await call('plan',draft); await run(install);
  await admin('/nginx-binding',{...head(install),revision:null,site:'edge',versions:[1,2],baseline:next});
  Object.assign(m.value,{schemaVersion:2,image:next,imageCommit:artifact.commit,nginx:{version:2,contentEncoding:true}});
  const change = {...draft,...head(install),action:'update'};
  await call('plan',change,409);
  await call('plan',{...change,nginx:{...config,commit:m.commit}},409);
  const p = await call('plan',{...change,nginx:config});
  assert.equal(p.plan.manifest.commit,m.commit);
  assert.equal(p.plan.manifest.imageCommit,artifact.commit);
  m.text = JSON.stringify(m.value)+' ';
  assert.equal((await run(p)).status,'rejected');
  assert.equal((await run(await call('plan',{...change,nginx:config}))).sourceCommit,artifact.commit);
});
