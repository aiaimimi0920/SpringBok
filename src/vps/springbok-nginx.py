#!/usr/bin/python3 -I
"""Install root-owned, without arguments in sudoers. Never output nginx diagnostics."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import select
import socket
import stat
import subprocess
import sys
import tempfile
import time

BASE = Path('/etc/nginx/springbok')
NGINX = '/usr/sbin/nginx'
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/'}


def require(ok):
    if not ok:
        raise ValueError('nginx precondition')


def protected(path, directory=False):
    info = path.lstat()
    require(info.st_uid == 0 and not info.st_mode & 0o022)
    if directory:
        require(stat.S_ISDIR(info.st_mode))
    else:
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 4096)
    return path


def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def render(version):
    require(type(version) is int and version in (1, 2))
    field = 'proxy_set_header Content-Encoding $http_content_encoding;\n' if version == 2 else ''
    return ('set $springbok_revision v%d;\n' % version + field).encode()


def details(raw):
    version = next(n for n in (1, 2) if raw == render(n))
    return dict(version=version, contentEncoding=version == 2, hash=digest(raw))


def run(*args):
    return subprocess.run(args, cwd='/', env=ENV, check=True, timeout=8, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout


def gateway_limits(dump, blocks, include, port):
    # Additional guardrails on the audited layout. The digest also seals TLS,
    # method guards, inherited settings and the rest of the header allowlist.
    lines = {b' '.join(line.split()) for line in dump.splitlines() if not line.lstrip().startswith(b'#')}
    rates = re.findall(rb'(?m)^\s*limit_req_zone\s+\$binary_remote_addr\s+zone=(\w+):\w+\s+rate=2000r/m;', dump)
    caps = re.findall(rb'(?m)^\s*limit_conn_zone\s+\$binary_remote_addr\s+zone=(\w+):\w+;', dump)
    require(any(b'limit_req zone=' + z + b' burst=333' + tail in lines for z in rates for tail in (b';', b' nodelay;')))
    require(any(b'limit_conn ' + z + b' 200;' in lines for z in caps))
    files = re.split(rb'(?m)^# configuration file ([^\n]+):\n', dump)
    sources = dict(zip(files[1::2], files[2::2]))
    for uri, body in blocks:
        if uri == b'/' or include not in body:
            continue
        for line in body.splitlines():
            part = line.strip()
            if part.startswith(b'include ') and part != include:
                body += b'\n' + sources[part[8:-1]]
        directives = {b' '.join(line.split()) for line in body.splitlines() if not line.lstrip().startswith(b'#')}
        require({b'client_max_body_size 128m;', b'proxy_pass_request_headers off;', b'proxy_buffering off;',
                 b'proxy_set_header Authorization $http_authorization;'} <= directives)
        for timeout in (b'proxy_read_timeout ', b'proxy_send_timeout '):
            require(any(line.startswith(timeout) for line in directives))
        proxy = b'proxy_pass http://127.0.0.1:%d' % port
        require(proxy + b';' in directives or proxy + uri + b';' in directives)
        require(not any(line.lower().startswith(b'proxy_set_header content-encoding ') for line in directives))


def baseline(path, raw, target=None):
    # Seal the administrator-reviewed include graph. Never return the dump over SSH.
    dump = run(NGINX, '-T')
    marker = ('# configuration file %s:\n' % path).encode()
    require(dump.count(marker) == 1 and marker + raw in dump)
    include = ('include %s;' % path).encode()
    require(dump.count(include) == 3)
    # Accept only direct, literal includes in the three audited exact locations.
    # The administrator still reviews the full graph, including inherited directives.
    # Gateway uses inline method/session guards before its header allowlist.
    literal = re.sub(rb'(?m)^[ \t]*if *\([^{}\n]*\) *\{ *return (?:400|405); *\} *$', b'', dump)
    blocks = re.findall(rb'(?m)^\s*location\s+=\s+(/[^\s{]*)\s*\{([^{}]*)\}', literal)
    locations = [uri for uri, body in blocks if include in map(bytes.strip, body.splitlines())]
    require(sorted(locations) == [b'/', b'/v1/responses', b'/v1/responses/compact'])
    if target and target['app'] == 'gateway-standalone':
        gateway_limits(dump, blocks, include, target['port'])
    return digest(dump.replace(marker + raw, marker, 1))


def live(site, version):
    # A new connection must be served by the generation that loaded this include.
    protected(Path('/run'), True)
    endpoint = '/run/springbok-' + site + '.sock'
    info = os.lstat(endpoint)
    require(stat.S_ISSOCK(info.st_mode) and info.st_uid == 0)
    until = time.monotonic() + 4
    while True:
        try:
            with socket.socket(socket.AF_UNIX) as sock:
                sock.settimeout(1)
                sock.connect(endpoint)
                sock.sendall(b'GET / HTTP/1.0\r\nHost: localhost\r\n\r\n')
                with sock.makefile('rb') as reply:
                    header, _, body = reply.read(2048).partition(b'\r\n\r\n')
                    if header.startswith(b'HTTP/1.1 200 ') and body == ('v%d' % version).encode():
                        return
        except OSError:
            if time.monotonic() >= until:
                raise
        require(time.monotonic() < until)
        time.sleep(0.1)


def stage(data):
    with tempfile.NamedTemporaryFile(dir=BASE, prefix='.candidate-', delete=False) as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
        return Path(out.name)


def test_candidate(staged, path):
    # Only the child sees the bind mount. The master continues to read the old file.
    run('/usr/bin/unshare', '--mount', '--propagation', 'private', '/bin/sh', '-ec',
        'mount --bind "$1" "$2"; exec /usr/sbin/nginx -t', 'nginx-test', str(staged), str(path))


def examine(site, path, raw, expected, target=None):
    require(protected(path).read_bytes() == raw and baseline(path, raw, target) == expected)
    live(site, details(raw)['version'])
    require(protected(path).read_bytes() == raw)


def update(site, path, old, new, expected, lock):
    installed = False
    staged = stage(new) if old != new else None
    try:
        if staged:
            test_candidate(staged, path)
            examine(site, path, old, expected)
            require(protected(staged).read_bytes() == new)
            os.replace(staged, path)
            installed = True
            os.fsync(lock)
            require(baseline(path, new) == expected)
            run(NGINX, '-s', 'reload')
            examine(site, path, new, expected)
        # Keep the host lock while the unprivileged parent checks Compose. EOF,
        # timeout or a negative acknowledgement rolls back only this candidate.
        print(json.dumps(dict(status='staged', current=details(new))), flush=True)
        require(select.select([sys.stdin], [], [], 270)[0])
        require(sys.stdin.buffer.readline(16) == b'commit\n')
        examine(site, path, new, expected)
    except Exception:
        # Never overwrite a third-party edit. Restore only our own exact candidate.
        if installed and protected(path).read_bytes() == new:
            backup = stage(old)
            try:
                require(protected(path).read_bytes() == new)
                os.replace(backup, path)
                os.fsync(lock)
                require(baseline(path, old) == expected)
                try:
                    run(NGINX, '-s', 'reload')
                except subprocess.CalledProcessError:
                    # The master may never have received the first signal.
                    # Only a live old generation can establish recovery below.
                    live(site, details(old)['version'])
            finally:
                backup.unlink(missing_ok=True)
        examine(site, path, old, expected)
        return 'restored'
    finally:
        if staged:
            staged.unlink(missing_ok=True)
    return 'applied'


def managed(data, lock):
    require(set(data) == {'target', 'site', 'baseline', 'version', 'expectedHash', 'apply'})
    site = data['site']
    require(re.fullmatch('[a-z][a-z0-9-]{0,30}', site) and type(data['apply']) is bool)
    policy = json.loads(protected(BASE / (site + '.json')).read_bytes())
    require(set(policy) == {'target', 'baseline', 'versions'} and policy['target'] == data['target'])
    require(set(policy['target']) == {'connection', 'instance', 'project', 'app', 'port'})
    require(policy['versions'] in ([1], [2], [1, 2]) and all(type(v) is int for v in policy['versions']))
    require(policy['baseline'] == data['baseline'])
    path = BASE / (site + '.inc')
    old = protected(path).read_bytes()
    before = details(old)
    examine(site, path, old, policy['baseline'], policy['target'])
    if data['version'] is None:
        require(not data['apply'] and data['expectedHash'] is None)
        return dict(status='current', current=before)
    require(data['version'] in policy['versions'] and data['expectedHash'] == before['hash'])
    new = render(data['version'])
    if not data['apply']:
        return dict(status='preview', before=before, after=details(new))
    status = update(site, path, old, new, policy['baseline'], lock)
    return dict(status=status, current=details(new if status == 'applied' else old))


def main():
    require(os.geteuid() == 0)
    os.umask(0o077)
    for directory in (Path('/etc'), BASE.parent, BASE):
        protected(directory, True)
    lock = os.open(BASE, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if len(sys.argv) == 3 and sys.argv[1] == '--baseline':
            site = sys.argv[2]
            require(re.fullmatch('[a-z][a-z0-9-]{0,30}', site))
            path = BASE / (site + '.inc')
            raw = protected(path).read_bytes()
            live(site, details(raw)['version'])
            return dict(baseline=baseline(path, raw), current=details(raw))
        require(len(sys.argv) == 1)
        raw = sys.stdin.buffer.readline(4097)
        require(len(raw) <= 4096)
        return managed(json.loads(raw), lock)
    finally:
        os.close(lock)


if __name__ == '__main__':
    try:
        print(json.dumps(main()), flush=True)
    except Exception:
        sys.exit(1)
