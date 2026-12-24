import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { profiles, checkedFiles } from '../cloud/ssh-profiles.mjs';
import { remoteProgram, remoteCommand } from '../cloud/ssh-remote.mjs';

const gateway = profiles({})[0];
const source = process.env.GATEWAY_DEPLOY_DIR;
const read = async url => new Response(readFileSync(join(source, url.split('/deploy/')[1])));
test('Gateway bootstrap uses workerd manual redirects and rejects a redirect before reading the body', async () => {
  const redirects = []; let bodyRead = false;
  await assert.rejects(checkedFiles(gateway, async (url, options) => {
    redirects.push(options.redirect);
    return { status:302, get body() { bodyRead = true; return null; } };
  }));
  assert.ok(redirects.length && redirects.every(mode => mode === 'manual'));
  assert.equal(bodyRead, false);
});
test('SSH profile pins bootstrap source, rejects altered bytes, restricts generic HTTP projects', async () => {
  await assert.rejects(checkedFiles(gateway, async () => new Response('substitute')));
  const app = { id:'api',repository:'ghcr.io/example/app',containerPort:8080 };
  const configure = patch => profiles({ VPS_HTTP_APPS: JSON.stringify([{...app,...patch}]) });
  for (const patch of [{command:'id'},{id:gateway.id},{repository:gateway.repository},{containerPort:0}]) assert.throws(() => configure(patch));
  const web = JSON.parse((await checkedFiles(configure({})[1]))['docker-compose.yml']).services.web;
  assert.deepEqual(web.ports,['127.0.0.1:${SERVICE_PORT}:8080']);
});

// Run the actual SSH command body in a private home. Intercept Docker argv, never use a host socket.
const harness = String.raw`
import contextlib,io,json,os,shlex,sys,subprocess,tempfile,uuid
from pathlib import Path
from unittest.mock import patch
data = json.load(sys.stdin)
program = shlex.split(data['command'])
assert program == ['/usr/bin/python3','-I','-c',data['program']]
profile = data['profile']
containers = {}
conflict = None
pull_fail = False
cache = {}
pulls = []
wrong_pull = False
platform = 'linux/amd64'
changes = []
def fake(argv, **opts):
    assert argv[0] == '/usr/bin/docker' and opts['env']['DOCKER_HOST'].startswith('unix:')
    args = argv[1:]
    out = ''
    if args[0] == 'info': out = 'linux'
    elif args == ['version','--format','{{.Server.Os}}/{{.Server.Arch}}']: out = 'linux/amd64'
    elif args[:2] == ['compose','version']: out = '2.30.1'
    elif args[0] in ('network','volume'): out = 'foreign' if args[0] == conflict else ''
    elif args[0] == 'ps': out = '\n'.join(containers)
    elif args[0] == 'inspect': out = json.dumps([containers[args[-1]]])
    elif args[:2] == ['image','inspect']:
        assert args[2:4] == ['--format','{{.Os}}/{{.Architecture}} {{json .RepoDigests}}']
        if args[-1] not in cache: raise subprocess.CalledProcessError(1,argv)
        out = platform+' '+json.dumps(cache[args[-1]])
    elif args[:2] == ['image','pull']:
        target = args[-1]; pulls.append(target)
        if pull_fail: raise subprocess.CalledProcessError(1,argv)
        cache[target] = [] if wrong_pull else [target.removeprefix('docker.io/library/')]
    elif args[0] == 'compose':
        changes.append(args)
        assert '--no-build' in args and '--wait' in args and 'never' in args
        base = opts['cwd']
        overrides = json.loads((base/(plan['taskId']+'.json')).read_text())['services']
        if containers: assert '--no-deps' in args and args[-1] == 'gateway'
        for name,svc in overrides.items():
            if '--no-deps' in args and name != 'gateway': continue
            labels = {'com.docker.compose.service':name,'com.docker.compose.project':plan['project'],**svc['labels']}
            containers[name] = dict(Config=dict(Image=svc['image'],Labels=labels),State=dict(Running=True,Health=dict(Status='healthy')),
                NetworkSettings=dict(Ports={'4200/tcp':[dict(HostIp='127.0.0.1',HostPort='4200')]}))
    else: raise AssertionError('unexpected argv')
    return subprocess.CompletedProcess(argv,0,stdout=out)
def run(mode,expected):
    payload = dict(mode=mode,plan=plan,files=data['files'],credentials={'management':'x'*32,'apiKey':'y'*32})
    with patch('sys.stdin',io.StringIO(json.dumps(payload))), patch('subprocess.run',fake), patch('os.geteuid',return_value=1000), contextlib.redirect_stdout(io.StringIO()) as output:
        exec(compile(data['program'],'remote','exec'),{})
    result = json.loads(output.getvalue())
    assert result['status'] == expected, (mode,expected,result)
with tempfile.TemporaryDirectory() as directory:
    os.environ['HOME'] = directory
    first = str(uuid.uuid4())
    plan = dict(project='sb-fresh',profile=profile,port=4200,taskId=first,instance=first,action='install',previous=None,image='sha256:'+'1'*64)
    root = Path(directory)/'.springbok-sb-fresh'
    for conflict in ('volume','network'): run('apply','unstarted')
    conflict = None
    pull_fail=True; run('apply','unstarted'); pull_fail=False
    target=profile['repository']+'@'+plan['image']
    assert pulls == [target]
    wrong_pull=True; run('apply','unstarted'); wrong_pull=False
    cache[target]=['ghcr.io/other/repo@'+plan['image']]; run('apply','unstarted')
    assert pulls == [target,target]
    cache[target]=[target]; pulls.clear()
    platform='linux/arm64'; run('apply','unstarted'); platform='linux/amd64'
    assert not root.exists() and not changes
    with patch('os.path.lexists',return_value=True): run('apply','unstarted')
    run('inspect','ready'); run('apply','healthy'); run('apply','unstarted'); run('reconcile','healthy')
    assert pulls == list(profile['dependencies'].values())
    assert len(changes)==1 and (root/'.env').stat().st_mode & 0o777 == 0o600
    env = (root/'.env').read_text(); assert 'GATEWAY_BIND_HOST=127.0.0.1' in env
    for name in ('redis','postgres'):
        config = containers[name]['Config']
        config['Image'] = config['Image'].removeprefix('docker.io/library/')
    plan.update(action='update',head=first,taskId=str(uuid.uuid4()),previous=plan['image'],image='sha256:'+'2'*64)
    labels = containers['gateway']['Config']['Labels']
    labels['springbok.instance']='manual'; run('apply','unstarted'); labels['springbok.instance']=first
    containers['manual']=containers.pop('gateway'); run('apply','unstarted'); containers['gateway']=containers.pop('manual')
    assert len(changes)==1
    pulls.clear(); pull_fail=True; run('apply','unstarted')
    assert pulls == [profile['repository']+'@'+plan['image']] and len(changes)==1
    cache[pulls[0]] = pulls.copy(); pulls.clear()
    run('apply','healthy'); run('reconcile','healthy')
    assert not pulls
    assert len(changes)==2 and (root/'.env').read_text()==env
    (root/'.env').write_text('modified'); run('reconcile','unstarted')
    print((root/(first+'.json')).read_text())
`;

const container = process.env.SSH_TEST_PYTHON_IMAGE;
test('SSH remote ownership, conflict, interrupted preparation, install and guarded updates', {
  skip: process.platform !== 'linux' && !container,
}, async () => {
  const files = source ? await checkedFiles(gateway, read) : Object.fromEntries(gateway.files.map(n => [n, 'fixture']));
  const args = container ? ['run','--rm','--network=none','-i',container,'python','-I','-c',harness] : ['-I','-c',harness];
  const result = spawnSync(container ? 'docker' : 'python3',args,{ encoding:'utf8', timeout:30000,
    input:JSON.stringify({command:remoteCommand, program:remoteProgram, profile:gateway, files}) });
  assert.equal(result.status,0,result.stderr);
  if (!source) return;
  assert.deepEqual(JSON.parse(readFileSync(join(source,'springbok.ssh.json'))),gateway);
  const template = readFileSync(join(source,'docker-compose.yml'),'utf8').replaceAll('\r\n','\n');
  assert.equal(template, files['docker-compose.yml']);
  const cwd=mkdtempSync(join(tmpdir(),'ssh-compose-'));
  writeFileSync(join(cwd,'docker-compose.yml'),template);
  writeFileSync(join(cwd,'.env'),'GATEWAY_BIND_HOST=127.0.0.1\nGATEWAY_MANAGEMENT_TOKEN='+crypto.randomUUID()+'\n');
  const rendered=spawnSync('docker',['compose','-p','sb-fresh','-f','docker-compose.yml','-f','-','config','--format','json'],{
    cwd, input:result.stdout,encoding:'utf8',timeout:30000,
    env:Object.fromEntries(['PATH','HOME','SystemRoot','USERPROFILE','ProgramFiles','ProgramData','LOCALAPPDATA','APPDATA','TEMP','TMP','PATHEXT'].map(k=>[k,process.env[k]])) });
  assert.equal(rendered.status,0,'isolated Compose render failed');
  const { services } = JSON.parse(rendered.stdout);
  assert.equal(services.gateway.ports[0].host_ip,'127.0.0.1');
  for (const [name,svc] of Object.entries(services)) {
    assert.equal(svc.image,name==='gateway' ? gateway.repository+'@sha256:'+'1'.repeat(64) : gateway.dependencies[name]);
    assert.equal(svc.labels['springbok.instance'],services.gateway.labels['springbok.instance']);
  }
});
