// Explicit local integration only. See docs/ssh-compose-test.md for isolated host setup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { adminFixture } from './admin-fixture.mjs';
import { flags, provision, ref, ticket } from './ssh-key-client.mjs';

const box = process.argv[2];
assert.match(box,/^sb-vps16-[a-z0-9]+$/);
const docker = (...args) => execFileSync('docker',args,{ encoding:'utf8',timeout:30000 }).trim();
const host = (...args) => docker('exec',box,...args);
const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(docker('port',box,'22/tcp'))[1]);
assert.equal(docker('inspect','--format','{{.Config.Image}}',box),'docker:29-dind');
assert.equal(docker('inspect','--format','{{json .HostConfig.Binds}}',box),'null');
const fingerprint = host('ssh-keygen','-lf','/etc/ssh/ssh_host_ed25519_key.pub').split(' ')[1];
const app = { id:'live-web',repository:'127.0.0.1/springbok/web',containerPort:8080 };
const images = [1,2].map(n => {
  const full = host('docker','image','inspect','--format','{{index .RepoDigests 0}}',`${app.repository}:v${n}`);
  assert.equal(full.split('@')[0],app.repository);
  return { image:full.split('@')[1],artifact:{tag:`V1.0.${n}`,commit:String(n).repeat(40)} };
});
const f = await adminFixture({ ...flags, CONNECTIONS_ENCRYPTION_KEY:randomBytes(32).toString('hex'),
  VPS_HTTP_APPS:JSON.stringify([app]) },{ connections:true,sba:true,entryPoint:'tests/cloud/ssh-local-vault.mjs' });
try {
  const endpoint = { name:'Isolated',host:'vps.test.invalid',username:'deploy',port,fingerprint };
  const x = await provision(f,endpoint,publicKey => {
    execFileSync('docker',['exec','-i','-u','deploy',box,'sh','-ec','umask 077; cat > /home/deploy/.ssh/authorized_keys'],{input:publicKey+'\n'});
  });
  const target = { connection:x.host.id,project:'sb-live-'+randomBytes(4).toString('hex'),app:app.id,port:randomInt(18000,28000) };
  await x.configure([target]);
  const { call } = x;
  await call('/session');
  let parent = { instanceId:null,previousTaskId:null };
  async function run(action,source,expected='healthy') {
    const preview = await call(action === 'verify' ? 'verify' : 'plan',{...target,...parent,action,...source});
    const accepted = await call('submit',ticket(preview));
    assert.deepEqual(ref(accepted),ref(preview));
    assert.equal(accepted.status,'queued');
    let result;
    for (let i=0;i<36;i++) {
      await delay(2500);
      result = await call('state',ref(accepted));
      if (!['running','executing','queued'].includes(result.status)) break;
    }
    assert.equal(result.status,expected,JSON.stringify(result));
    if (expected === 'healthy') {
      if (parent.instanceId) assert.equal(result.instanceId,parent.instanceId);
      parent = { instanceId:result.instanceId,previousTaskId:result.taskId };
      const current = (await call('services')).services[0].current;
      assert.deepEqual(current,result);
      const actual = await call('versions',{...target,...parent});
      assert.equal(actual.image,source.image); assert.equal(actual.sourceCommit,current.sourceCommit);
      assert.equal(actual.version,current.version);
      const n = images.findIndex(i => i.image === source.image)+1;
      assert.equal(host('wget','-qO-',`http://127.0.0.1:${target.port}/`),'v'+n);
      const id = host('docker','ps','-q','--filter','label=com.docker.compose.project='+target.project);
      const env = host('docker','inspect','--format','{{json .Config.Env}}',id);
      assert.ok(!env.includes(x.key) && !env.includes('PRIVATE KEY') && !env.includes(f.bindings.CONNECTIONS_ENCRYPTION_KEY));
    }
    console.log(action,result.status,result.code ?? '',result.instanceId,result.taskId,result.image);
    return result;
  }
  await run('install',images[0]);
  const bad = await run('update',{...images[1],artifact:images[0].artifact},'rejected');
  assert.equal(bad.code,'IMAGE_CHECK_FAILED');
  await run('update',images[1]);
  await run('verify',{image:images[1].image});
  await run('rollback',{image:images[0].image});
} finally { await f.close(); }
