import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionsFixture } from './connections-fixture.mjs';
import { accountFixture, iap } from '../iap-fixture.mjs';

const endpoint = { name:'Demo', host:'vps.example.org', port:22, username:'deploy', fingerprint:'SHA256:'+'B'.repeat(43) };
const credentials = { management:crypto.randomUUID(), apiKey:crypto.randomUUID() };
const image = 'sha256:'+'4'.repeat(64), image2 = 'sha256:'+'5'.repeat(64);
async function setup(t) {
  const { f } = await connectionsFixture({ ENABLE_SSH_PUSH:'yes', TEST_SSH:'yes',
    VPS_HTTP_APPS:JSON.stringify([{ id:'demo-http',repository:'ghcr.io/example/app',containerPort:8080 }]) });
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
  return { f, call, stub, host, draft, preview };
}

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
  assert.equal((await call()).tasks[0].status,'unknown');
  await call('/preview',draft({project:'sb-lost'}),409);
  await call('/reconcile',{taskId:lost.plan.taskId});
  assert.equal((await call()).instances.length,2);
  const cancel=await preview({project:'sb-cancel'}); await call('/submit',cancel);
  await call('/cancel',{taskId:cancel.plan.taskId}); await (await stub()).runPush();
  assert.equal((await call()).tasks[0].status,'cancelled');
});
