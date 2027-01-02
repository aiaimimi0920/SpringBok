// Fixed Python helpers for the SSH program. Docker output never crosses the SSH boundary.
export const imageProgram = String.raw`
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
        check_platform(actual,platform)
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

def check_platform(actual, platform):
    global code
    if actual != platform:
        code = 'ARCH_MISMATCH'
        raise ValueError()

def verify_image(target, platform, release, expected_id=None):
    global code
    code = 'IMAGE_CHECK_FAILED'
    image_id, system, arch, refs, labels = image_metadata(target)
    check_platform(system+'/'+arch, platform)
    need(isinstance(refs,list) and image_matches(target, refs) and release_labels(labels) == release)
    if expected_id is not None:
        prefix = target.split('@')[0]+'@'
        need(image_id == expected_id and {r for r in refs if r.startswith(prefix)} == {target})

def cached_release(repository, release):
    prefix = repository+'@'
    try:
        image_id, _, _, refs, _ = image_metadata(repository+':'+release['tag'])
    except subprocess.CalledProcessError:
        # A pull by digest creates no tag. Treat the filtered list only as hints;
        # re-inspect the immutable reference before accepting a unique candidate.
        rows = docker('image','ls','--all','--digests','--no-trunc',
            '--filter','label=org.opencontainers.image.version='+release['tag'],
            '--filter','label=org.opencontainers.image.revision='+release['commit'],
            '--format','{{.Repository}}@{{.Digest}} {{.ID}}',timeout=4)
        candidates = {line for line in rows.splitlines() if line.startswith(prefix+'sha256:')}
        if len(candidates) != 1: return None
        target, image_id = candidates.pop().split()
        need(re.fullmatch('sha256:[0-9a-f]{64}',image_id))
        return target, image_id
    matches = {r for r in (refs or []) if r.startswith(prefix)}
    return (matches.pop(),image_id) if len(matches) == 1 else None

def resolve_release(repository, release):
    global code
    code = 'IMAGE_CHECK_FAILED'
    tag = release['tag']
    need(re.fullmatch(r'V[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}', tag) and re.fullmatch('[0-9a-f]{40}', release['commit']))
    platform = docker('version', '--format', '{{.Server.Os}}/{{.Server.Arch}}')
    need(re.fullmatch(r'linux/[a-z0-9_]+', platform))
    cached = cached_release(repository, release)
    if cached:
        target, image_id = cached
        digest = target.removeprefix(repository+'@')
        need(re.fullmatch('sha256:[0-9a-f]{64}',digest) and image_id)
        verify_image(target,platform,release,image_id)
        return digest
    # One registry snapshot: the top-level digest and the target platform's OCI config.
    code = 'REGISTRY_INSPECT_FAILED'
    raw = docker('buildx','imagetools','inspect','--format','{{.Manifest.Digest}} {{json .Image}}',repository+':'+tag,timeout=15)
    code = 'IMAGE_CHECK_FAILED'
    digest, config = raw.split(' ',1)
    need(re.fullmatch('sha256:[0-9a-f]{64}',digest))
    images = json.loads(config)
    selected = images.get(platform, images)
    check_platform(selected['os']+'/'+selected['architecture'],platform)
    need(release_labels(selected['config']['Labels']) == release)
    return digest
`;
