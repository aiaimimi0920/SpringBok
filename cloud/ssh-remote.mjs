import { bodyLimitProgram } from './ssh-body-limits.mjs';

// Run inside the verified container, never against a host port that could be rebound.
// The expected key and optional retired key arrive via stdin, not exec arguments.
export const gatewayProbe = String.raw`
async function check() {
  const [current, retired] = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  if (!current || process.env.GATEWAY_API_KEY !== current) throw new Error();
  const rejected = retired ?? require('node:crypto').randomUUID();
  const requests = [[null, 401], [current, 200], [rejected, 401]];
  for (const [key, expected] of requests) {
    const result = await fetch('http://127.0.0.1:4200/v1/models', {
      redirect:'error', signal:AbortSignal.timeout(3500), headers:key ? { authorization:'Bearer '+key } : {},
    });
    await result.body?.cancel();
    if (result.status !== expected) throw new Error();
  }
  process.stdout.write('verified');
}
check().catch(() => process.exit(1));
`;

// Check the configured origin and actual management readiness using only container-local HTTP.
export const publicOriginProbe = String.raw`
const expected = require('node:fs').readFileSync(0,'utf8');
async function check() {
  if (process.env.GATEWAY_PUBLIC_BASE_URL !== expected || !process.env.GATEWAY_MANAGEMENT_TOKEN) throw new Error();
  const response = await fetch('http://127.0.0.1:4200/v1/internal/gateway/readiness', {
    redirect:'error', signal:AbortSignal.timeout(5000), headers:{authorization:'Bearer '+process.env.GATEWAY_MANAGEMENT_TOKEN}
  });
  if (!response.ok) throw new Error();
  const {readiness} = await response.json();
  if (readiness?.ok !== true || readiness?.checks?.publicBaseUrl !== true) throw new Error();
  process.stdout.write('verified');
}
check().catch(() => process.exit(1));
`;

// Fixed, read-only snapshot of the managed Gateway object volume. No paths or
// credential contents are returned. Reject unexpected aliases and symlinks.
export const storageProbe = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const mode = fs.readFileSync(0,'utf8');
if (!['before','after'].includes(mode)) throw new Error();
const driver = process.env.AI_GATEWAY_OBJECT_STORAGE_DRIVER;
const root = process.env.AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR;
if (process.env.OBJECT_STORAGE_DRIVER || process.env.OBJECT_STORAGE_LOCAL_DIR ||
    process.env.CREDENTIAL_OBJECT_STORAGE_LOCAL_DIR) throw new Error();
const configured = driver === 'local' && root === '/data/objects';
if (mode === 'after' ? !configured : !(configured || (!driver && !root))) throw new Error();
let count = 0, bytes = 0, directories = 0;
const hash = crypto.createHash('sha256');
function walk(base, rel = '', old = false) {
  const full = path.join(base, rel);
  let stat;
  try { stat = fs.lstatSync(full); } catch (e) { if (e.code === 'ENOENT' && !rel) return; throw e; }
  if (stat.isSymbolicLink()) throw new Error();
  if (stat.isDirectory()) {
    if (++directories > 4096 || rel.split(path.sep).length > 32) throw new Error();
    for (const name of fs.readdirSync(full).sort()) walk(base, path.join(rel,name),old);
  } else {
    if (old || !stat.isFile() || ++count > 4096 || (bytes += stat.size) > 64*1024*1024) throw new Error();
    const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const actual = fs.fstatSync(fd);
      if (!actual.isFile() || actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size) throw new Error();
      hash.update(JSON.stringify([rel,stat.size]));
      const chunk = Buffer.alloc(Math.min(65536, stat.size + 1));
      let left = stat.size;
      while (left) {
        const n = fs.readSync(fd,chunk,0,Math.min(chunk.length,left),null);
        if (!n) throw new Error();
        hash.update(chunk.subarray(0,n)); left -= n;
      }
      if (fs.readSync(fd,chunk,0,1,null) || fs.fstatSync(fd).mtimeMs !== actual.mtimeMs) throw new Error();
    } finally { fs.closeSync(fd); }
  }
}
if (!configured) {
  // Do not discard any objects still in the old container filesystem.
  if (process.cwd() !== '/app') throw new Error();
  walk('/app/.runtime/ai-gateway-objects','',true);
}
if (!fs.lstatSync('/data').isDirectory()) throw new Error();
walk('/data/objects');
process.stdout.write(JSON.stringify({ count, digest:hash.digest('hex') }));
`;

// Single fixed program. SSH invokes the login shell, so no plan or secret goes in the command.
// JSON on stdin is data only. Docker runs with an argv array and a fixed local socket.
export const remoteProgram = String.raw`
import hashlib, json, os, re, secrets, socket, stat, subprocess, sys
from pathlib import Path

os.umask(0o077)
home = Path.home()
env = dict(HOME=str(home), PATH='/usr/bin:/bin', DOCKER_HOST='unix:///var/run/docker.sock')
request = json.load(sys.stdin)
mode = request['mode']
started = False

def need(ok):
    if not ok:
        raise ValueError('precondition')

def docker(*args, cwd=None, timeout=15, payload=None):
    return subprocess.run(['/usr/bin/docker', *args], check=True, cwd=cwd, env=env,
        timeout=timeout, stdin=subprocess.DEVNULL if payload is None else None, input=payload, stderr=subprocess.DEVNULL,
        stdout=subprocess.PIPE, text=True).stdout.strip()

def image_matches(target, refs):
    # Docker's familiar form drops docker.io and, for official images, library/.
    alias = target.removeprefix('docker.io/')
    if target.startswith('docker.io/library/'):
        alias = alias.removeprefix('library/')
    return target in refs or alias in refs

def ensure_image(target, platform):
    need(re.fullmatch(r'[a-z0-9._/-]+@sha256:[0-9a-f]{64}', target))
    def inspect():
        value = docker('image', 'inspect', '--format', '{{.Os}}/{{.Architecture}} {{json .RepoDigests}}', target)
        actual, refs = value.split(' ', 1)
        need(actual == platform)
        return json.loads(refs)
    try:
        refs = inspect()
    except subprocess.CalledProcessError:
        docker('image', 'pull', target, timeout=90)
        refs = inspect()
    need(isinstance(refs, list) and image_matches(target, refs))

def image_metadata(target):
    # Docker omits Labels on some images; direct .Config.Labels then fails the whole template.
    fmt = '[{{json .Id}},{{json .Os}},{{json .Architecture}},{{json .RepoDigests}},{{json (index .Config "Labels")}}]'
    return json.loads(docker('image','inspect','--format',fmt,target))

def release_labels(labels):
    return dict(tag=labels.get('org.opencontainers.image.version'),commit=labels.get('org.opencontainers.image.revision'))

def verify_image(target, platform, release):
    image_id, system, arch, refs, labels = image_metadata(target)
    need(system+'/'+arch == platform and target in refs and release_labels(labels) == release)
    return image_id

def resolve_release(repository, release):
    tag = release['tag']
    need(re.fullmatch(r'V[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}', tag) and re.fullmatch('[0-9a-f]{40}', release['commit']))
    platform = docker('version', '--format', '{{.Server.Os}}/{{.Server.Arch}}')
    need(re.fullmatch(r'linux/[a-z0-9_]+', platform))
    ref = repository+':'+tag
    try:
        cached = image_metadata(ref)
    except subprocess.CalledProcessError:
        cached = None
    if cached:
        image_id, _, _, refs, _ = cached
        matches = [r for r in (refs or []) if r.startswith(repository+'@')]
        if len(matches) == 1:
            digest = matches[0].split('@')[1]
            need(re.fullmatch('sha256:[0-9a-f]{64}',digest))
            need(verify_image(repository+'@'+digest,platform,release) == image_id)
            return digest
    # One registry snapshot: the top-level digest and the target platform's OCI config.
    raw = docker('buildx','imagetools','inspect','--format','{{.Manifest.Digest}} {{json .Image}}',ref,timeout=15)
    digest, config = raw.split(' ',1)
    need(re.fullmatch('sha256:[0-9a-f]{64}',digest))
    images = json.loads(config)
    selected = images.get(platform, images)
    need(selected['os']+'/'+selected['architecture'] == platform and release_labels(selected['config']['Labels']) == release)
    return digest

def ready():
    need(sys.platform == 'linux' and os.geteuid() != 0 and os.access(home, os.W_OK))
    owned(home, True)
    need(docker('info', '--format', '{{.OSType}}') == 'linux')
    version = docker('compose', 'version', '--short').lstrip('v').split('.')
    need(tuple(map(int, version[:2])) >= (2, 20))

def write(path, value, public=False):
    with path.open('x', encoding='utf8') as f:
        f.write(value)
        f.flush()
        os.fsync(f.fileno())
    if public:
        path.chmod(0o644)

def owned(path, directory=False):
    st = path.lstat()
    need((stat.S_ISDIR if directory else stat.S_ISREG)(st.st_mode))
    need(st.st_uid == os.getuid() and not st.st_mode & 0o022)
    return path

def read(path):
    return json.loads(owned(path).read_text(encoding='utf8'))

def file_hash(path):
    return hashlib.sha256(owned(path).read_bytes()).hexdigest()

def inventory():
    ids = docker('ps', '-aq', '--no-trunc', '--filter', label).splitlines()
    need(len(ids) == len(images))
    result = {}
    for cid in ids:
        data = json.loads(docker('inspect', '--type', 'container', cid))[0]
        tags = data['Config']['Labels']
        service = tags['com.docker.compose.service']
        need(tags['com.docker.compose.project'] == project and tags['springbok.instance'] == instance)
        need(service in images and service not in result)
        expected = images[service]
        need(image_matches(expected, [data['Config']['Image']]))
        need(data['State']['Running'] and data['State']['Health']['Status'] == 'healthy')
        if service == app:
            ports = [p for bindings in data['NetworkSettings']['Ports'].values() for p in (bindings or [])]
            need(ports == [{'HostIp':'127.0.0.1', 'HostPort':str(plan['port'])}])
        result[service] = cid
    return result

def empty():
    need(not os.path.lexists(root))
    need(not docker('ps', '-aq', '--filter', label))
    need(not docker('ps', '-aq', '--filter', 'name=^/'+project+'[-_](gateway|postgres|redis|web)[-_][0-9]+$'))
    for resource in ('volume', 'network'):
        need(not docker(resource, 'ls', '-q', '--filter', label))
        need(not docker(resource, 'ls', '-q', '--filter', 'name=^' + project + '_'))
    with socket.socket() as s:
        s.bind(('127.0.0.1', plan['port']))

def setup():
    root.mkdir(mode=0o700)
    write(root/'instance', json.dumps(identity))
    values = {'SERVICE_PORT':plan['port']}
    if app == 'gateway':
        password = secrets.token_hex(32)
        values = dict(GATEWAY_BIND_HOST='127.0.0.1', GATEWAY_PORT=plan['port'],
            GATEWAY_CONSOLE_REMOTE_ACCESS='false', GATEWAY_MANAGEMENT_TOKEN=request['credentials']['management'],
            GATEWAY_API_KEY=request['credentials']['apiKey'], GATEWAY_API_KEY_SECRET=secrets.token_hex(32),
            AI_GATEWAY_OBJECT_STORAGE_DRIVER='local', AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR='/data/objects',
            GATEWAY_POSTGRES_PASSWORD=password, GATEWAY_DATABASE_URL='postgres://gateway:'+password+'@postgres:5432/gateway')
        (root/'postgres/initdb').mkdir(parents=True)
        (root/'postgres/initdb').chmod(0o755)
    write(root/'.env', ''.join(k+'='+str(v)+'\n' for k,v in values.items()))
    files = request['files']
    for name,text in files.items():
        need(name == 'docker-compose.yml' or re.fullmatch(r'postgres/initdb/[a-z0-9-]+\.sql', name))
        write(root/name, text, name.endswith('.sql'))
    write(root/'checks', json.dumps({n:file_hash(root/n) for n in ['.env', *files]}))

def match():
    owned(root, True)
    need(read(root/'instance') == identity)
    checks = read(root/'checks')
    need(set(checks) == {'.env', *profile.get('files',['docker-compose.yml'])})
    need(not (root/'.env').stat().st_mode & 0o077)
    if app == 'gateway':
        owned(root/'postgres', True)
        owned(root/'postgres/initdb', True)
    for name,expected in checks.items():
        need(name in ['.env','docker-compose.yml', *profile.get('files', [])])
        need(file_hash(root/name) == expected)

def compose(*args):
    docker('compose', '--project-name', project, '--env-file', '.env', '-f', 'docker-compose.yml',
        '-f', override.name, *args, cwd=root, timeout=200)

def check_api(cid, current, retired=None):
    probe = ${JSON.stringify(gatewayProbe)}
    need(docker('exec', '-i', cid, 'node', '-e', probe, payload=json.dumps([current, retired])) == 'verified')

def api_config():
    text = owned(root/'.env').read_text(encoding='utf8')
    lines = text.splitlines()
    values = dict(line.split('=', 1) for line in lines)
    current = values['GATEWAY_API_KEY']
    need(len(lines) == len(values) and re.fullmatch('[a-zA-Z0-9_-]{32,128}', current))
    need(values['GATEWAY_CONSOLE_REMOTE_ACCESS'] == 'false' and values['GATEWAY_BIND_HOST'] == '127.0.0.1')
    return current, values

def change_env(task, values):
    staged, manifest = root/(task+'.env'), root/(task+'.checks')
    write(staged, ''.join(k+'='+v+'\n' for k,v in values.items()))
    checks = read(root/'checks')
    checks['.env'] = file_hash(staged)
    write(manifest, json.dumps(checks))
    # Each rename is atomic. An interruption between them fails match() closed.
    os.replace(staged, root/'.env')
    os.replace(manifest, root/'checks')
    match()

def gateway_data_volume(cid):
    data = json.loads(docker('inspect','--type','container',cid))[0]
    mounts = [m for m in data['Mounts'] if m['Destination'] == '/data']
    need(len(mounts) == 1 and mounts[0]['Type'] == 'volume' and
        mounts[0]['Name'] == project+'_gateway_data' and mounts[0]['RW'])
    need(not any(m['Destination'].startswith('/data/') for m in data['Mounts']))
    return mounts[0]['Name']

def check_public_origin(cid, origin):
    need(docker('exec','-i',cid,'node','-e',${JSON.stringify(publicOriginProbe)},payload=origin,timeout=15) == 'verified')

def storage_snapshot(cid, mode):
    gateway_data_volume(cid)
    value = json.loads(docker('exec','-i',cid,'node','-e',${JSON.stringify(storageProbe)},payload=mode,timeout=30))
    need(set(value) == {'count','digest'} and isinstance(value['count'],int) and
        re.fullmatch('[a-f0-9]{64}',value['digest']))
    return value

${bodyLimitProgram}
def run():
    global project, root, instance, plan, profile, label, images, identity, app, override, started
    ready()
    if mode == 'probe':
        return {'status':'ready'}
    plan = request['plan']
    action, task = plan['action'], plan['taskId']
    profile, project, instance = plan['profile'], plan['project'], plan['instance']
    need(re.fullmatch('sb-[a-z][a-z0-9-]{0,30}', project) and re.fullmatch('[a-f0-9-]{36}', task))
    root = home/('.springbok-'+project)
    label = 'label=com.docker.compose.project='+project
    app = profile['service']
    api = action in ('verify-api','rotate-api')
    rotate = action == 'rotate-api'
    storage = action == 'persist-objects'
    public_origin = action == 'set-public-base-url'
    limits = action == 'set-request-body-limits'
    if limits:
        requested = body_profile(plan['responsesMiB'])
        need(request.get('credentials') is None)
    if public_origin:
        origin = plan['publicBaseUrl']
        need(len(origin) <= 261 and re.fullmatch(r'https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}', origin))
    if api or storage or public_origin or limits:
        need(profile['id'] == 'gateway-standalone' and app == 'gateway' and plan['previous'] == plan['image'])
    else:
        need(action in ('install','update','rollback','restart','verify'))
    identity = [instance, project, plan['port'], profile]
    images = dict(profile['dependencies'])
    if plan['previous'] or plan['image']:
        images[app] = profile['repository']+'@'+(plan['previous'] or plan['image'])
    receipt = root/(task+'.done')
    override = root/(task+'.json')
    if action == 'install' and mode != 'reconcile':
        empty()
        old = {}
    else:
        match()
        if mode == 'reconcile':
            proof = read(receipt)
            images[app] = profile['repository']+'@'+plan['image']
            need(proof['ids'] == inventory() and proof['plan'] == plan)
            if api:
                need(proof['envHash'] == file_hash(root/'.env'))
                check_api(proof['ids'][app], api_config()[0])
            if storage:
                need(proof['envHash'] == file_hash(root/'.env'))
                need(proof['objectSnapshot'] == storage_snapshot(proof['ids'][app], 'after'))
                check_api(proof['ids'][app], api_config()[0])
            if public_origin or limits:
                need(proof['envHash'] == file_hash(root/'.env') and proof['dataVolume'] == gateway_data_volume(proof['ids'][app]))
                check_api(proof['ids'][app], api_config()[0])
                if limits:
                    need(read_limits(proof['ids'][app]) == requested)
                else:
                    check_public_origin(proof['ids'][app], origin)
            return proof['result']
        old = read(root/(plan['head']+'.done'))['ids']
        need(old == inventory())
    if mode == 'version':
        need(profile['id'] == 'gateway-standalone' and action == 'verify')
        image_id, _, _, refs, labels = image_metadata(images[app])
        need(images[app] in refs and image_id == docker('inspect','--type','container','--format','{{.Image}}',old[app]))
        info = release_labels(labels or {})
        if not re.fullmatch(r'V[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}',info['tag'] or '') or not re.fullmatch('[0-9a-f]{40}',info['commit'] or ''):
            return {'status':'ready'}
        return dict(status='ready',**info)
    if mode == 'resolve':
        need(profile['id'] == 'gateway-standalone' and action in ('install','update') and plan['image'] is None)
        return dict(status='ready',image=resolve_release(profile['repository'],plan['release']))
    if storage:
        need(request.get('credentials') is None)
        current, values = api_config()
        need(all(values.get(k) in (None, v) for k,v in {
            'AI_GATEWAY_OBJECT_STORAGE_DRIVER':'local',
            'AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR':'/data/objects'}.items()))
        need(not any(k in values for k in ('OBJECT_STORAGE_DRIVER','OBJECT_STORAGE_LOCAL_DIR','CREDENTIAL_OBJECT_STORAGE_LOCAL_DIR')))
        image_id = docker('image','inspect','--format','{{.Id}}',images[app])
        need(image_id == docker('inspect','--type','container','--format','{{.Image}}',old[app]))
        before = storage_snapshot(old[app], 'before')
        if mode == 'apply':
            check_api(old[app],current)
            match()
            need(inventory() == old and api_config()[1] == values)
            need(storage_snapshot(old[app], 'before') == before)
    if public_origin or limits:
        need(request.get('credentials') is None)
        current, values = api_config()
        if limits:
            previous_limits = read_limits(old[app])
            need((previous_limits or body_profile(50)) != requested)
        else:
            need(not any(k in values for k in ('AI_GATEWAY_PUBLIC_BASE_URL','PUBLIC_BASE_URL')))
            need(values.get('GATEWAY_PUBLIC_BASE_URL') != origin)
        image_id = docker('image','inspect','--format','{{.Id}}',images[app])
        need(image_id == docker('inspect','--type','container','--format','{{.Image}}',old[app]))
        volume = gateway_data_volume(old[app])
        if mode == 'apply':
            check_api(old[app],current)
            match()
            need(inventory() == old and api_config()[1] == values)
            need(gateway_data_volume(old[app]) == volume)
            if limits:
                need(read_limits(old[app]) == previous_limits)
    if mode == 'inspect':
        return {'status':'ready'}
    need(mode == 'apply')
    if api:
        current, values = api_config()
        if rotate:
            credentials = request['credentials']
            need(set(credentials) == {'apiKey'})
            replacement = credentials['apiKey']
            need(re.fullmatch('[a-zA-Z0-9_-]{32,128}', replacement) and replacement not in values.values())
            # A running container can outlive a removed local repository reference.
            image_id = docker('image', 'inspect', '--format', '{{.Id}}', images[app])
            need(image_id and image_id == docker('inspect', '--type', 'container', '--format', '{{.Image}}', old[app]))
        else:
            need(request['credentials'] is None)
        check_api(old[app], current)
        match()
        need(inventory() == old and api_config()[1] == values)
    # Fetch before reserving a directory. Registry failures cannot strand an empty installation.
    if action in ('install','update','rollback'):
        targets = [profile['repository']+'@'+plan['image']]
        if action == 'install':
            targets.extend(profile['dependencies'].values())
        platform = docker('version', '--format', '{{.Server.Os}}/{{.Server.Arch}}')
        need(re.fullmatch(r'linux/[a-z0-9_]+', platform))
        for target in targets:
            ensure_image(target, platform)
        if 'release' in plan:
            need(profile['id'] == 'gateway-standalone' and action in ('install','update'))
            verify_image(targets[0],platform,plan['release'])
        if action == 'install':
            empty()
        else:
            match()
            need(inventory() == old)
    started = True
    if action == 'install':
        setup()
    write(root/(task+'.started'), task)
    images[app] = profile['repository']+'@'+plan['image']
    if action not in ('verify','verify-api'):
        services = {s:{'image':image, 'labels':{'springbok.instance':instance}} for s,image in images.items()}
        write(override, json.dumps({'services':services}))
        if action == 'restart':
            compose('restart', '--no-deps', app)
        elif rotate or storage or public_origin or limits:
            if rotate:
                values['GATEWAY_API_KEY'] = replacement
            elif limits:
                values.update(requested)
            elif public_origin:
                values['GATEWAY_PUBLIC_BASE_URL'] = origin
            else:
                values.update(AI_GATEWAY_OBJECT_STORAGE_DRIVER='local', AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR='/data/objects')
            change_env(task, values)
            compose('up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '150',
                '--force-recreate', '--no-deps', app)
        else:
            initial = action == 'install'
            compose('up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '150',
                *([] if initial else ['--no-deps', app]))
    if action == 'restart':
        import time
        for _ in range(60):
            if docker('inspect','--format','{{.State.Health.Status}}',old[app]) == 'healthy':
                break
            time.sleep(2)
    ids = inventory()
    need(all(ids[s] == cid for s,cid in old.items() if s != app or action in ('verify','verify-api','restart')))
    result = {'status':'healthy', 'taskId':task, 'instance':instance, 'image':plan['image']}
    proof = dict(plan=plan, ids=ids, result=result)
    if api:
        if rotate:
            need(ids[app] != old[app])
            check_api(ids[app], replacement, current)
        match()
        need(inventory() == ids and api_config()[1] == values)
        proof['envHash'] = file_hash(root/'.env')
        result['apiAuth'] = 'rotated' if rotate else 'verified'
    if storage:
        need(ids[app] != old[app] and storage_snapshot(ids[app], 'after') == before)
        check_api(ids[app],current)
        match()
        need(inventory() == ids and api_config()[1] == values)
        proof['envHash'] = file_hash(root/'.env')
        proof['objectSnapshot'] = before
        result['storageReady'] = True
    if public_origin or limits:
        need(ids[app] != old[app] and gateway_data_volume(ids[app]) == volume)
        check_api(ids[app],current)
        if limits:
            need(read_limits(ids[app]) == requested)
            need(docker('inspect','--type','container','--format','{{.Image}}',ids[app]) == image_id)
            result['responsesMiB'] = plan['responsesMiB']
        else:
            check_public_origin(ids[app],origin)
            result['publicBaseUrlReady'] = True
        match()
        need(inventory() == ids and api_config()[1] == values)
        proof['envHash'] = file_hash(root/'.env')
        proof['dataVolume'] = volume
    write(receipt, json.dumps(proof))
    return result

try:
    print(json.dumps(run()))
except Exception:
    print(json.dumps({'status':'unconfirmed' if started else 'unstarted'}))
`;
export const remoteCommand = `/usr/bin/python3 -I -c '${remoteProgram.replaceAll("'", "'\\''")}'`;
