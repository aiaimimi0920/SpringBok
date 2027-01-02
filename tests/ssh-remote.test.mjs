import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { profiles, checkedFiles } from '../cloud/ssh-profiles.mjs';
import { readManifest } from '../cloud/ssh-manifest.mjs';
import { gatewayProbe, publicOriginProbe, storageProbe, remoteProgram, remoteCommand } from '../cloud/ssh-remote.mjs';
import { gatewayReleases, verifyRelease } from '../cloud/ssh-releases.mjs';

const gateway = profiles({})[0];
test('VPS manifest is a bounded public data file, not a Compose or secret transport', async () => {
  const row = {id:'demo-api',repository:'ghcr.io/example/api',source:'Example/Api'};
  const configure = patch=>profiles({VPS_HTTP_APPS:JSON.stringify([{...row,...patch}])})[1];
  for (const patch of [{source:'../x'},{source:'x/y?token'},{source:'x/.'},{containerPort:80}]) assert.throws(()=>configure(patch));
  const profile = configure({}); await assert.rejects(checkedFiles(profile));
  const doc = {schemaVersion:1,id:row.id,repository:row.repository,containerPort:8080,image:'sha256:'+'1'.repeat(64)};
  const parse = body => readManifest(profile,'a'.repeat(40),async (url,opts)=>{
    assert.equal(opts.redirect,'manual'); assert.equal(opts.headers,undefined);
    return body instanceof Response ? body : new Response(body);
  });
  const json=JSON.stringify(doc);
  for (const patch of [{schemaVersion:2},{id:'other'},{repository:gateway.repository},{containerPort:65536},{image:'latest'},
    {command:'id'},{env:{}},{volumes:[]},{healthcheck:{}}]) await assert.rejects(parse(JSON.stringify({...doc,...patch})));
  for (const body of [Response.redirect('https://example.org/'),json+' '.repeat(4096),new Uint8Array([255]),
    '{"id":"shadow",'+json.slice(1),json.replaceAll('"id"','"\\u0069d"')]) await assert.rejects(parse(body));
  const {containerPort} = await parse(JSON.stringify(doc,null,2));
  const files = await checkedFiles({...profile,containerPort});
  assert.deepEqual(JSON.parse(files['docker-compose.yml']).services.web,
    {image:row.repository,restart:'unless-stopped',ports:['127.0.0.1:${SERVICE_PORT}:8080']});
});
const source = process.env.GATEWAY_DEPLOY_DIR;
const read = async url => new Response(readFileSync(join(source, url.split('/deploy/')[1])));
test('Release discovery bounds public responses and rejects redirects, duplicates, unsafe tags and moved commits', async () => {
  const row = { tag_name:'V1.0.1',target_commitish:'a'.repeat(40),draft:false,prerelease:false,published_at:'2026-12-01T00:00:00Z' };
  let resolved = row.target_commitish;
  const read = async (url, options) => {
    assert.equal(options.redirect,'manual'); assert.deepEqual(Object.keys(options.headers),['accept','user-agent']);
    if (url === 'https://api.github.com/repos/aiaimimi0920/Gateway/commits/refs/tags/V1.0.1') {
      assert.equal(options.headers.accept,'application/vnd.github.sha'); return new Response(resolved);
    }
    assert.equal(url,'https://api.github.com/repos/aiaimimi0920/Gateway/releases?per_page=20');
    return Response.json([row,{...row,draft:true},{...row,tag_name:'V01.0.1'},{...row,target_commitish:'main'},
      {...row,published_at:null},{...row,tag_name:'../latest'},{...row,prerelease:true}]);
  };
  const release = {tag:row.tag_name,commit:row.target_commitish};
  assert.deepEqual(await gatewayReleases(read),[release]);
  await verifyRelease(release,read);
  resolved = 'b'.repeat(40);
  await assert.rejects(verifyRelease(release,read));
  for (const response of [Response.redirect('https://example.org'),Response.json([row,row]),
    new Response(' '.repeat(524288)+'[]'),Response.json(Array(21).fill({})),new Response('[]',{status:403})]) {
    await assert.rejects(gatewayReleases(async () => response));
  }
});
test('Gateway authenticated release checks reject redirects, bad credentials and retargeted tags without fallback', async () => {
  const token = 'server-only', release = {tag:'V1.0.1',commit:'a'.repeat(40)};
  const row = {tag_name:release.tag,target_commitish:release.commit,draft:false,prerelease:false,published_at:'2026-12-01T00:00:00Z'};
  for (const failure of [Response.redirect('https://example.org'),new Response(null,{status:401}),new Response('b'.repeat(40))]) {
    const urls = [];
    const read = async (url,{headers,redirect}) => {
      urls.push(url);
      assert.equal(redirect,'manual'); assert.equal(headers.authorization,'Bearer '+token);
      return urls.length===1 ? Response.json([row]) : failure;
    };
    await assert.rejects(verifyRelease(release,read,token));
    assert.deepEqual(urls,['https://api.github.com/repos/aiaimimi0920/Gateway/releases?per_page=20',
      'https://api.github.com/repos/aiaimimi0920/Gateway/commits/refs/tags/V1.0.1']);
  }
});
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

test('Gateway auth probe requires anonymous denial, current access and retired denial without printing data', () => {
  const current = crypto.randomUUID(), retired = crypto.randomUUID();
  const fixture = `
    const statuses = JSON.parse(process.env.STATUSES);
    const keys = [undefined, 'Bearer '+process.env.GATEWAY_API_KEY, 'Bearer '+process.env.RETIRED];
    require('node:crypto').randomUUID = () => process.env.RETIRED;
    global.fetch = async (url, options) => {
      if (url !== 'http://127.0.0.1:4200/v1/models' || options.redirect !== 'error' ||
          options.headers.authorization !== keys.shift()) throw new Error();
      return new Response('private-response', {status:statuses.shift()});
    };
    process.on('exit', () => { if (statuses.length) process.exitCode = 1; });
  `;
  function probe(statuses, success, key=current, old=retired) {
    const result = spawnSync(process.execPath,['-e',fixture+gatewayProbe], { encoding:'utf8',timeout:5000,
      input:JSON.stringify([key,old]), env:{GATEWAY_API_KEY:current, RETIRED:retired, STATUSES:JSON.stringify(statuses)} });
    assert.equal(result.status,success ? 0 : 1); assert.equal(result.stderr,'');
    assert.equal(result.stdout,success ? 'verified' : '');
  }
  probe([401,200,401],true,current,null); probe([401,200,200],false,current,null); probe([401,200,401],true);
  probe([],false,retired); probe([200],false); probe([401,302],false); probe([401,200,200],false);
});

test('Storage snapshot checks canonical configuration and preserves object bytes without exporting them', () => {
  // Map only the two fixed directories to test-owned temporary locations.
  const cwd = mkdtempSync(join(tmpdir(),'ssh-storage-'));
  const prelude = `const fs = require('node:fs'), path = require('node:path');
    const base=process.env.FIXTURE_ROOT, mode=process.env.FIXTURE_CASE;
    const target=path.join(base,'data','objects'), legacy=path.join(base,'app','.runtime','ai-gateway-objects');
    fs.mkdirSync(target,{recursive:true}); fs.mkdirSync(legacy,{recursive:true});
    fs.writeFileSync(path.join(target,'object'),mode==='changed'?'different':'private-bytes');
    if (mode==='legacy') fs.writeFileSync(path.join(legacy,'object'),'unmigrated');
    process.cwd=()=>'/app';
    const map = x => typeof x==='string' && (x.startsWith('/data')||x.startsWith('/app')) ? path.join(base,...x.split('/').filter(Boolean)) : x;
    for (const name of ['lstatSync','readdirSync','openSync']) { const original=fs[name]; fs[name]=(x,...args)=>original(map(x),...args); }
    const Module=require('node:module'), load=Module._load;
    Module._load=(name,...args)=>name==='node:path'?path.posix:load(name,...args);
  `;
  function run(mode, phase, configured, expected) {
    const env = {...process.env,FIXTURE_ROOT:join(cwd,mode),FIXTURE_CASE:mode};
    for (const k of ['AI_GATEWAY_OBJECT_STORAGE_DRIVER','AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR','OBJECT_STORAGE_DRIVER','OBJECT_STORAGE_LOCAL_DIR','CREDENTIAL_OBJECT_STORAGE_LOCAL_DIR']) delete env[k];
    if (configured) { env.AI_GATEWAY_OBJECT_STORAGE_DRIVER='local'; env.AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR='/data/objects'; }
    if (mode==='wrong') env.AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR='/tmp/objects';
    const result = spawnSync(process.execPath,['-e','(()=>{'+prelude+'})();'+storageProbe],{encoding:'utf8',timeout:5000,input:phase,env});
    assert.equal(result.status,expected?0:1); assert.doesNotMatch(result.stdout,/private-bytes|unmigrated/);
    if (expected) return JSON.parse(result.stdout);
  }
  const before=run('before','before',false,true), after=run('after','after',true,true);
  assert.equal(before.count,1); assert.deepEqual(before,after);
  assert.notEqual(run('changed','after',true,true).digest,before.digest);
  run('legacy','before',false,false); run('missing','after',false,false); run('wrong','after',true,false);
});

test('Public origin probe requires matching env and actual management readiness', () => {
  const origin='https://gateway.example.org', token=crypto.randomUUID();
  const prelude=`
    global.fetch=async (url,options)=>{
      if(url!=='http://127.0.0.1:4200/v1/internal/gateway/readiness'||options.redirect!=='error'||options.headers.authorization!=='Bearer '+process.env.GATEWAY_MANAGEMENT_TOKEN)throw new Error();
      return Response.json({readiness:{ok:process.env.GOOD==='yes',checks:{publicBaseUrl:process.env.GOOD==='yes'}}});
    };
  `;
  for(const [input,good,expected] of [[origin,'yes',0],[origin,'no',1],['https://other.example.org','yes',1]]) {
    const result=spawnSync(process.execPath,['-e',prelude+publicOriginProbe],{encoding:'utf8',timeout:5000,input,env:{...process.env,GATEWAY_PUBLIC_BASE_URL:origin,GATEWAY_MANAGEMENT_TOKEN:token,GOOD:good}});
    assert.equal(result.status,expected); assert.equal(result.stdout,expected?'':'verified'); assert.ok(!result.stdout.includes(token));
  }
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
probes = []
failure = None
release = dict(tag='V1.10.0',commit='a'*40)
oci = {'org.opencontainers.image.version':release['tag'],'org.opencontainers.image.revision':release['commit']}
registry = []
cached_tag = False
local_rows = []
listed = []
local_id = 'sha256:'+'3'*64
def fake(argv, **opts):
    assert argv[0] == '/usr/bin/docker' and opts['env']['DOCKER_HOST'].startswith('unix:')
    args = argv[1:]
    out = ''
    if args[0] == 'info': out = 'linux'
    elif args == ['version','--format','{{.Server.Os}}/{{.Server.Arch}}']: out = 'linux/amd64'
    elif args[:2] == ['compose','version']: out = '2.30.1'
    elif args[0] in ('network','volume'): out = 'foreign' if args[0] == conflict else ''
    elif args[0] == 'ps': out = '\n'.join(containers)
    elif args[0] == 'inspect' and '--format' in args:
        assert args[-2:] == ['{{.Image}}','gateway'] or args[-1].startswith('gateway-')
        out = 'current-image'
    elif args[0] == 'inspect': out = json.dumps([containers[args[-1]]])
    elif args[0] == 'exec':
        assert args[1:5] == ['-i',next(k for k in containers if k.startswith('gateway')),'node','-e']
        if args[5] == data['publicOrigin']:
            assert 'GATEWAY_PUBLIC_BASE_URL='+opts['input']+'\n' in (root/'.env').read_text()
            return subprocess.CompletedProcess(argv,0,stdout='failed' if failure=='public-after' else 'verified')
        if args[5] == data['storage']:
            assert opts['input'] in ('before','after')
            if failure == 'storage-before' and opts['input'] == 'before': raise subprocess.CalledProcessError(1,argv)
            if opts['input'] == 'after':
                assert 'AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR=/data/objects' in (root/'.env').read_text()
            return subprocess.CompletedProcess(argv,0,stdout=json.dumps(dict(count=6,digest=('b' if failure=='storage-after' and opts['input']=='after' else 'a')*64)))
        assert args[5] == data['probe'] and opts['stdin'] is None
        current, retired = json.loads(opts['input'])
        assert current not in str(argv) and (not retired or retired not in str(argv))
        probes.append((current,retired))
        out = 'failed' if failure == ('after' if retired else 'before') else 'verified'
    elif args[:4] == ['image','inspect','--format','{{.Id}}']:
        assert args[-1] in cache
        out = 'different-image' if failure == 'image' else 'current-image'
    elif args[:3] == ['buildx','imagetools','inspect']:
        assert args[3:] == ['--format','{{.Manifest.Digest}} {{json .Image}}',profile['repository']+':V1.10.0']
        registry.append(args[-1])
        if failure == 'private': raise subprocess.CalledProcessError(1,argv,stderr='sensitive error')
        config = dict(os='linux',architecture=platform.split('/')[1],config=dict(Labels=oci))
        out = ('latest' if failure=='digest' else 'sha256:'+'2'*64)+' '+json.dumps(config if failure=='single' else {'linux/amd64':config})
    elif args[:2] == ['image','ls']:
        assert args[2:] == ['--all','--digests','--no-trunc','--filter','label=org.opencontainers.image.version='+plan['release']['tag'],
            '--filter','label=org.opencontainers.image.revision='+plan['release']['commit'],'--format','{{.Repository}}@{{.Digest}} {{.ID}}']
        listed.append(args)
        out = '\n'.join(local_rows)
    elif args[:3] == ['image','inspect','--format'] and args[3].startswith('[{{json .Id}}'):
        assert '(index .Config "Labels")' in args[3]
        ref = args[-1]
        if ref.endswith(':V1.10.0'):
            if not cached_tag: raise subprocess.CalledProcessError(1,argv)
            ref = profile['repository']+'@sha256:'+'2'*64
        out = json.dumps([local_id if local_rows else 'current-image','linux',platform.split('/')[1],cache[ref],None if failure=='missing-labels' else oci])
    elif args[:2] == ['image','inspect']:
        assert args[2:4] == ['--format','{{.Os}}/{{.Architecture}} {{json .RepoDigests}}']
        if args[-1] not in cache: raise subprocess.CalledProcessError(1,argv)
        out = platform+' '+json.dumps(cache[args[-1]])
    elif args[:2] == ['image','pull']:
        target = args[-1]; pulls.append(target)
        if pull_fail: raise subprocess.CalledProcessError(1,argv)
        cache[target] = [] if wrong_pull else [target.removeprefix('docker.io/library/')]
    elif args[0] == 'compose':
        if failure == 'compose': raise subprocess.CalledProcessError(1,argv,stderr='sensitive error')
        if failure == 'timeout': raise subprocess.TimeoutExpired(argv,1)
        changes.append(args)
        assert '--no-build' in args and '--wait' in args and 'never' in args
        base = opts['cwd']
        overrides = json.loads((base/(plan['taskId']+'.json')).read_text())['services']
        if containers: assert '--no-deps' in args and args[-1] == 'gateway'
        for name,svc in overrides.items():
            if '--no-deps' in args and name != 'gateway': continue
            cid = name
            if '--force-recreate' in args:
                assert name == 'gateway' and '--no-deps' in args
                containers.pop(next(k for k in containers if k.startswith('gateway')))
                cid = 'gateway-'+str(len(changes))
            labels = {'com.docker.compose.service':name,'com.docker.compose.project':plan['project'],**svc['labels']}
            env_lines = (base/'.env').read_text().splitlines() if name=='gateway' else []
            containers[cid] = dict(Config=dict(Image=svc['image'],Labels=labels,Env=env_lines),State=dict(Running=True,Health=dict(Status='healthy')),
                NetworkSettings=dict(Ports={'4200/tcp':[dict(HostIp='127.0.0.1',HostPort='4200')]}),
                Mounts=[dict(Destination='/data',Type='volume',Name=plan['project']+'_gateway_data',RW=True)])
    else: raise AssertionError('unexpected argv')
    return subprocess.CompletedProcess(argv,0,stdout=out)
def run(mode,expected,credentials=None):
    if plan['action'] == 'install': credentials = {'management':'x'*32,'apiKey':'y'*32}
    payload = dict(mode=mode,plan=plan,files=data['files'],credentials=credentials)
    with patch('sys.stdin',io.StringIO(json.dumps(payload))), patch('subprocess.run',fake), patch('os.geteuid',return_value=1000), contextlib.redirect_stdout(io.StringIO()) as output:
        exec(compile(data['program'],'remote','exec'),{})
    result = json.loads(output.getvalue())
    assert result['status'] == expected, (mode,expected,result)
    if mode == 'resolve' and expected == 'ready': assert result['image'] == 'sha256:'+'2'*64
    if mode == 'version' and expected == 'ready':
        assert result == (dict(status='ready') if failure=='missing-labels' else dict(status='ready',**release))
    if expected == 'healthy' and plan['action'].endswith('-api'):
        assert result['apiAuth'] == ('rotated' if plan['action'] == 'rotate-api' else 'verified')
    if expected == 'healthy' and plan['action'] == 'persist-objects': assert result['storageReady'] is True
    if expected == 'healthy' and plan['action'] == 'set-public-base-url': assert result['publicBaseUrlReady'] is True
    if expected == 'healthy' and plan['action'] == 'set-request-body-limits': assert result['responsesMiB'] == plan['responsesMiB']
    assert all(c*32 not in output.getvalue() for c in 'xyz')
    assert 'sensitive error' not in output.getvalue()
    return result
with tempfile.TemporaryDirectory() as directory:
    os.environ['HOME'] = directory
    first = str(uuid.uuid4())
    plan = dict(project='sb-fresh',profile=profile,port=4200,taskId=first,instance=first,action='install',previous=None,image='sha256:'+'1'*64)
    root = Path(directory)/'.springbok-sb-fresh'
    initial = plan.copy(); plan.update(image=None,release=release)
    run('resolve','ready'); failure='single'; run('resolve','ready')
    failure='digest'; run('resolve','unstarted'); failure=None
    platform='linux/arm64'; run('resolve','unstarted'); platform='linux/amd64'
    plan['release'] = dict(release,commit='b'*40); run('resolve','unstarted')
    assert not root.exists() and not pulls and not changes and len(registry)==5
    plan=initial
    for conflict in ('volume','network'): run('apply','unstarted')
    conflict = None
    pull_fail=True; assert run('apply','unstarted')['code']=='IMAGE_PULL_FAILED'; pull_fail=False
    target=profile['repository']+'@'+plan['image']
    assert pulls == [target]
    wrong_pull=True; run('apply','unstarted'); wrong_pull=False
    cache[target]=['ghcr.io/other/repo@'+plan['image']]; run('apply','unstarted')
    assert pulls == [target,target]
    cache[target]=[target]; pulls.clear()
    platform='linux/arm64'; assert run('apply','unstarted')['code']=='ARCH_MISMATCH'; platform='linux/amd64'
    assert not root.exists() and not changes
    with patch('os.path.lexists',return_value=True): run('apply','unstarted')
    run('inspect','ready'); run('apply','healthy'); run('apply','unstarted'); run('reconcile','healthy'); run('abort','unstarted')
    assert pulls == list(profile['dependencies'].values())
    assert len(changes)==1 and (root/'.env').stat().st_mode & 0o777 == 0o600
    env = (root/'.env').read_text(); assert 'GATEWAY_BIND_HOST=127.0.0.1' in env
    for name in ('redis','postgres'):
        config = containers[name]['Config']
        config['Image'] = config['Image'].removeprefix('docker.io/library/')
    plan.update(action='update',head=first,taskId=str(uuid.uuid4()),previous=plan['image'],image='sha256:'+'2'*64)
    mount = containers['gateway']['Mounts'][0]
    mount['RW']=False; run('inspect','unstarted'); mount['RW']=True
    labels = containers['gateway']['Config']['Labels']
    labels['springbok.instance']='manual'; run('apply','unstarted'); labels['springbok.instance']=first
    containers['manual']=containers.pop('gateway'); run('apply','unstarted'); containers['gateway']=containers.pop('manual')
    assert len(changes)==1
    pulls.clear(); pull_fail=True; run('apply','unstarted')
    assert pulls == [profile['repository']+'@'+plan['image']] and len(changes)==1
    cache[pulls[0]] = pulls.copy(); pulls.clear()
    plan.update(image=None,release=release)
    # Pulling by digest does not create a version tag. The registry is private.
    digest_ref = profile['repository']+'@sha256:'+'2'*64
    candidate = digest_ref+' '+local_id
    foreign = 'ghcr.io/other/repo@sha256:'+'2'*64+' '+local_id
    failure='private'; local_rows=[foreign,candidate,candidate]
    run('resolve','ready'); assert len(registry)==5 and not pulls and len(changes)==1
    local_rows=[candidate+'0']; run('resolve','unstarted')
    local_rows=[digest_ref+' sha256:'+'0'*64]; run('resolve','unstarted')
    local_rows=[candidate]; platform='linux/arm64'; assert run('resolve','unstarted')['code']=='ARCH_MISMATCH'; platform='linux/amd64'
    plan['release']=dict(release,commit='b'*40); assert run('resolve','unstarted')['code']=='IMAGE_CHECK_FAILED'; plan['release']=release
    for refs in ([target],[digest_ref,target]):
        cache[digest_ref]=refs; assert run('resolve','unstarted')['code']=='IMAGE_CHECK_FAILED'
    cache[digest_ref]=[digest_ref]
    assert len(registry)==5
    for local_rows in ([foreign],[candidate,target+' '+local_id]):
        assert run('resolve','unstarted')['code']=='REGISTRY_INSPECT_FAILED'
    assert len(registry)==7 and not pulls and len(changes)==1
    local_rows=[]; failure=None; cached_tag=True; scans=len(listed)
    run('resolve','ready'); assert len(registry)==7 and len(listed)==scans
    plan.update(image='sha256:'+'2'*64,release=dict(release,commit='b'*40)); run('apply','unstarted')
    assert not pulls and len(changes)==1 and not (root/(plan['taskId']+'.started')).exists()
    plan['release']=release
    failure='timeout'; assert run('apply','unconfirmed')['code']=='COMPOSE_UNCONFIRMED'
    plan['taskId']=str(uuid.uuid4())
    failure='compose'; assert run('apply','unconfirmed')['code']=='COMPOSE_EXIT'; failure=None
    assert run('abort','baseline')['image']==plan['previous']
    import fcntl
    fd=os.open(directory,os.O_DIRECTORY); fcntl.flock(fd,fcntl.LOCK_EX)
    run('abort','unstarted'); os.close(fd)
    containers['gateway']['State']['Running']=False; run('abort','unstarted'); containers['gateway']['State']['Running']=True
    assert len(changes)==1 and not pulls
    plan['taskId']=str(uuid.uuid4())
    run('apply','healthy'); run('reconcile','healthy')
    assert not pulls
    assert len(changes)==2 and (root/'.env').read_text()==env
    containers['gateway']['Config']['Env'].append('GATEWAY_MAX_BODY_RESPONSES=52428800')
    run('reconcile','unstarted'); containers['gateway']['Config']['Env'].pop()
    run('reconcile','healthy')
    def advance(action):
        plan.update(action=action,head=plan['taskId'],taskId=str(uuid.uuid4()),previous=plan['image'])
    del plan['release']; advance('verify'); run('version','ready')
    failure='missing-labels'; run('version','ready'); failure=None; plan.update(action='verify-api')
    run('inspect','ready'); assert not probes
    failure='before'; run('apply','unstarted'); failure=None
    run('apply','healthy'); run('reconcile','healthy')
    assert probes == [('y'*32,None)]*3 and len(changes)==2
    advance('rotate-api')
    for value in ['x'*32,'y'*32,'z'*32+'\nEXTRA=1','short']:
        run('apply','unstarted',{'apiKey':value})
    new = {'apiKey':'z'*32}
    failure='image'; run('apply','unstarted',new); failure=None
    failure='before'; run('apply','unstarted',new); failure=None
    assert len(changes)==2 and (root/'.env').read_text()==env and not (root/(plan['taskId']+'.started')).exists()
    run('apply','healthy',new)
    assert probes[-2:] == [('y'*32,None),('z'*32,'y'*32)]
    assert len(changes)==3 and not pulls and (root/'.env').read_text()==env.replace('y'*32,'z'*32)
    assert (root/'.env').stat().st_mode & 0o777 == 0o600
    for path in root.glob('*'):
        if path.is_file() and path.name != '.env': assert all(c*32 not in path.read_text() for c in 'xyz')
    run('reconcile','healthy'); assert len(changes)==3
    failure='before'; run('reconcile','unstarted'); failure=None
    rotated = (root/'.env').read_text()
    (root/'.env').write_text('modified'); run('reconcile','unstarted')
    (root/'.env').write_text(rotated); run('reconcile','healthy')
    # Legacy managed .env fixture: removes only the two new defaults and rebuilds
    # a matching manifest as if originally installed by the old program.
    import hashlib
    legacy = ''.join(line+'\n' for line in rotated.splitlines() if not line.startswith('AI_GATEWAY_OBJECT_STORAGE_'))
    assert 'AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR=/data/objects' in rotated
    (root/'.env').write_text(legacy)
    checks = json.loads((root/'checks').read_text()); checks['.env'] = hashlib.sha256((root/'.env').read_bytes()).hexdigest()
    (root/'checks').write_text(json.dumps(checks))
    advance('persist-objects')
    cid = next(k for k in containers if k.startswith('gateway'))
    mount = containers[cid]['Mounts'][0]; mount['RW']=False; run('inspect','unstarted'); mount['RW']=True
    failure='storage-before'; run('apply','unstarted'); failure=None
    assert (root/'.env').read_text()==legacy and len(changes)==3
    run('inspect','ready'); run('apply','healthy'); run('reconcile','healthy')
    assert len(changes)==4 and (root/'.env').read_text()==legacy+'AI_GATEWAY_OBJECT_STORAGE_DRIVER=local\nAI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR=/data/objects\n'
    failure='storage-after'; run('reconcile','unstarted'); failure=None
    saved=(root/'.env').read_text(); advance('set-public-base-url')
    for value in ['http://gateway.example.org','https://gateway.example.org/v1','https://a.example.org\nEXTRA=1','https://user@a.example.org']:
        plan['publicBaseUrl']=value; run('inspect','unstarted')
    plan['publicBaseUrl']='https://gateway.example.org'
    run('inspect','ready'); assert (root/'.env').read_text()==saved and len(changes)==4
    run('apply','healthy'); run('reconcile','healthy')
    assert len(changes)==5 and (root/'.env').read_text()==saved+'GATEWAY_PUBLIC_BASE_URL=https://gateway.example.org\n'
    failure='public-after'; run('reconcile','unstarted'); failure=None
    del plan['publicBaseUrl']; advance('set-request-body-limits')
    saved=(root/'.env').read_text()
    for value in (0,50,129,True,'128',None):
        plan['responsesMiB']=value; run('inspect','unstarted')
    plan['responsesMiB']=128
    run('inspect','ready'); run('apply','unstarted',{'apiKey':'w'*32})
    failure='before'; run('apply','unstarted'); failure=None
    assert (root/'.env').read_text()==saved and len(changes)==5
    run('apply','healthy'); run('reconcile','healthy')
    assert (root/'.env').read_text()==saved+'GATEWAY_MAX_REQUEST_BODY_BYTES=134217728\nGATEWAY_MAX_BODY_RESPONSES=134217728\nGATEWAY_MAX_BODY_CHAT_COMPLETIONS=52428800\n'
    runtime=next(v['Config']['Env'] for k,v in containers.items() if k.startswith('gateway'))
    last=runtime.pop(); run('reconcile','unstarted'); runtime.append(last)
    advance('set-request-body-limits'); run('inspect','unstarted')
    plan['responsesMiB']=50; run('apply','healthy'); run('reconcile','healthy')
    assert (root/'.env').read_text().startswith(saved) and (root/'.env').read_text().count('=52428800\n')==3
    del plan['responsesMiB']; advance('rotate-api'); failure='after'; run('apply','unconfirmed',{'apiKey':'w'*32})
    assert not (root/(plan['taskId']+'.done')).exists()
    run('reconcile','unstarted'); assert len(changes)==8
    print((root/(first+'.json')).read_text())
`;

const container = process.env.SSH_TEST_PYTHON_IMAGE;
test('detached SSH job releases pipes before work ends, binds receipts and never spools secrets or replays', {
  skip: process.platform !== 'linux',
}, async () => {
  const home = mkdtempSync(join(tmpdir(),'ssh-job-')), taskId = crypto.randomUUID();
  const plan = { taskId, project:'sb-demo' }, secret = crypto.randomUUID();
  const program = remoteProgram.replace('def locked_run():', String.raw`
def run():
    import time
    if mode == 'apply':
        with (home/'calls').open('a') as f: f.write('1')
        for _ in range(500):
            if (home/'release').exists(): break
            time.sleep(0.01)
        need((home/'release').exists())
    else:
        need(mode == 'reconcile' and not (home/'drift').exists())
    return dict(status='healthy')
def locked_run():`);
  const invoke = (mode, patch={}) => {
    const result = spawnSync('python3',['-I','-c',program],{encoding:'utf8',timeout:2500,env:{HOME:home},
      input:JSON.stringify({ mode,plan:{...plan,...patch},...(mode==='dispatch'?{credentials:secret}:{}) })});
    assert.equal(result.status,0,result.stderr); return JSON.parse(result.stdout);
  };
  assert.equal(invoke('collect').status,'unavailable');
  assert.equal(invoke('dispatch').status,'pending');
  assert.equal(invoke('collect').status,'pending');
  assert.equal(invoke('dispatch',{project:'sb-other'}).status,'unavailable');
  writeFileSync(join(home,'release'),'1');
  let reply;
  for (let i=0;i<20;i++) {
    reply=invoke('collect'); if(reply.status==='finished') break;
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.deepEqual(reply,{status:'finished',taskId,result:{status:'healthy'}});
  assert.equal(invoke('dispatch').status,'pending');
  assert.equal(readFileSync(join(home,'calls'),'utf8'),'1');
  const directory = join(home,'.springbok-job-'+taskId);
  for(const name of ['binding','result']) assert.ok(!readFileSync(join(directory,name),'utf8').includes(secret));
  writeFileSync(join(home,'drift'),'1');
  assert.equal(invoke('collect').status,'unavailable');
  writeFileSync(join(directory,'result'),'{');
  assert.equal(invoke('collect').status,'unavailable');
});

test('SSH remote ownership, conflict, interrupted preparation, install and guarded updates', {
  skip: process.platform !== 'linux' && !container,
}, async () => {
  const files = source ? await checkedFiles(gateway, read) : Object.fromEntries(gateway.files.map(n => [n, 'fixture']));
  const args = container ? ['run','--rm','--network=none','-i',container,'python','-I','-c',harness] : ['-I','-c',harness];
  const result = spawnSync(container ? 'docker' : 'python3',args,{ encoding:'utf8', timeout:30000,
    input:JSON.stringify({command:remoteCommand, program:remoteProgram, probe:gatewayProbe, publicOrigin:publicOriginProbe, storage:storageProbe, profile:gateway, files}) });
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
