import { bodyLimitProgram } from './ssh-body-limits.mjs';

import { gatewayProbe, publicOriginProbe, storageProbe } from './ssh-probes.mjs';
export { gatewayProbe, publicOriginProbe, storageProbe };

// Single fixed program. SSH invokes the login shell, so no plan or secret goes in the command.
// JSON on stdin is data only. Docker runs with an argv array and a fixed local socket.
export const remoteProgram = String.raw`
import fcntl, hashlib, json, os, re, secrets, socket, stat, subprocess, sys
from pathlib import Path

os.umask(0o077)
home = Path.home()
env = dict(HOME=str(home), PATH='/usr/bin:/bin', DOCKER_HOST='unix:///var/run/docker.sock')
request = json.load(sys.stdin)
mode = request['mode']
started = False
code = 'HOST_CHECK_FAILED'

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
    global code
    need(re.fullmatch(r'[a-z0-9._/-]+@sha256:[0-9a-f]{64}', target))
    def inspect():
        global code
        code = 'IMAGE_CHECK_FAILED'
        value = docker('image', 'inspect', '--format', '{{.Os}}/{{.Architecture}} {{json .RepoDigests}}', target)
        actual, refs = value.split(' ', 1)
        if actual != platform:
            code = 'ARCH_MISMATCH'
            raise ValueError()
        return json.loads(refs)
    try:
        refs = inspect()
    except subprocess.CalledProcessError:
        code = 'IMAGE_PULL_FAILED'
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
    global code
    need(not os.path.lexists(root))
    need(not docker('ps', '-aq', '--filter', label))
    need(not docker('ps', '-aq', '--filter', 'name=^/'+project+'[-_](gateway|postgres|redis|web)[-_][0-9]+$'))
    for resource in ('volume', 'network'):
        need(not docker(resource, 'ls', '-q', '--filter', label))
        need(not docker(resource, 'ls', '-q', '--filter', 'name=^' + project + '_'))
    with socket.socket() as s:
        code = 'PORT_BIND_FAILED'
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
    global code
    code = 'CONFIG_CHECK_FAILED'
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
        if file_hash(root/name) != expected:
            if name == '.env': code = 'ENV_CHECKSUM_DRIFT'
            raise ValueError()
    code = 'INVENTORY_FAILED'

def compose(*args):
    global code
    code = 'COMPOSE_UNCONFIRMED'
    try:
        docker('compose', '--project-name', project, '--env-file', '.env', '-f', 'docker-compose.yml',
            '-f', override.name, *args, cwd=root, timeout=200)
    except subprocess.CalledProcessError as error:
        if error.returncode > 0: code = 'COMPOSE_EXIT'
        raise
    code = 'POSTCHECK_FAILED'

def check_api(cid, current, retired=None):
    global code
    code = 'API_PROBE_FAILED'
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
    global project, root, instance, plan, profile, label, images, identity, app, override, started, code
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
    code = 'INVENTORY_FAILED'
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
    if mode == 'abort':
        need(action in ('install','update','rollback') and not os.path.lexists(receipt))
        if action != 'install':
            need(owned(root/(task+'.started')).read_text(encoding='utf8') == task)
            head = read(root/(plan['head']+'.done'))
            need(head['plan']['taskId'] == plan['head'] and head['plan']['instance'] == instance and
                head['plan']['image'] == plan['previous'] and head['ids'] == inventory())
        return dict(status='baseline',taskId=task,instance=instance,image=plan['previous'],head=plan.get('head'))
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
        code = 'IMAGE_CHECK_FAILED'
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
            code = 'INVENTORY_FAILED'
            empty()
        else:
            match()
            need(inventory() == old)
    started = True
    code = 'SETUP_FAILED'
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
    code = 'POSTCHECK_FAILED'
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
    code = 'RECEIPT_WRITE_FAILED'
    write(receipt, json.dumps(proof))
    return result

def locked_run():
    if mode not in ('apply','abort'): return run()
    fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return run()
    finally:
        os.close(fd)

try:
    print(json.dumps(locked_run()))
except Exception:
    failure = dict(status='unconfirmed' if started else 'unstarted',code=code)
    if mode == 'apply' and started:
        failure.update(taskId=plan['taskId'], instance=instance, image=plan['image'])
    print(json.dumps(failure))
`;
export const remoteCommand = `/usr/bin/python3 -I -c '${remoteProgram.replaceAll("'", "'\\''")}'`;
