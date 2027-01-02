import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Exercise the installed helper's actual template and graph checks without root or a running server.
test('Nginx helper seals the include graph and admits only the two Gateway allowlists', {
  skip:process.platform !== 'linux',
}, () => {
  const helper = readFileSync(new URL('../src/vps/springbok-nginx.py',import.meta.url),'utf8');
  const check = String.raw`
def reject(fn):
    try: fn()
    except (ValueError, StopIteration, KeyError): return
    raise AssertionError('unsafe graph accepted')

path = BASE/'edge.inc'
include = b'include /etc/nginx/springbok/edge.inc;'
target = dict(app='gateway-standalone',port=4200)
site = b'''limit_req_zone $binary_remote_addr zone=req:10m rate=2000r/m;
limit_conn_zone $binary_remote_addr zone=conn:10m;
limit_req zone=req burst=333 nodelay;
limit_conn conn 200;
'''
for route in (b'/v1/responses', b'/v1/responses/compact'):
    site += b'location = '+route+b''' {
    if ($gateway_vps_session_invalid) { return 400; }
    if ($request_method != POST) { return 405; }
    client_max_body_size 128m;
    proxy_pass http://127.0.0.1:4200;
    include /etc/nginx/approved.inc;
    include /etc/nginx/springbok/edge.inc;
}
'''
site += b'''location = / {
    include /etc/nginx/springbok/edge.inc;
    return 200 $springbok_revision;
}
# configuration file /etc/nginx/approved.inc:
proxy_pass_request_headers off;
proxy_set_header Authorization $http_authorization;
proxy_buffering off;
proxy_read_timeout 360s;
proxy_send_timeout 360s;
# configuration file /etc/nginx/springbok/edge.inc:
'''
def inspect(graph, version=1):
    global run
    raw = render(version)
    run = lambda *args: graph + raw
    return baseline(path, raw, target)
assert inspect(site) == inspect(site,2) != inspect(site.replace(b'360s',b'300s'))
assert render(2) == render(1).replace(b'v1;',b'v2;')+b'proxy_set_header Content-Encoding $http_content_encoding;\n'
reject(lambda: render(True))
reject(lambda: details(render(1)+b'extra;'))
for before, after in [(b'2000r/m',b'60r/m'),(b'333',b'10'),(b'conn 200',b'conn 6'),(b'128m',b'50m'),
    (b'4200',b'9999'),(b'/compact',b'/other'),(b'headers off',b'headers on'),(b'Authorization',b'Other'),
    (b'buffering off',b'buffering on'),(include,b'# '+include),(include,include+b'\n'+include)]:
    reject(lambda: inspect(site.replace(before,after,1)))
`;
  const source = helper.split('if __name__ ==')[0] + check;
  const result = spawnSync('python3',['-I','-'],{input:source,encoding:'utf8',timeout:5000});
  assert.equal(result.status,0,result.stderr);
});
