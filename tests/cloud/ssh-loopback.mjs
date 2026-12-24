// Optional interop check: Python + Paramiko. Loopback only; no user keys, Docker or external services.
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = (await build({ stdin: { resolveDir:root, contents:`
  import { executeSsh, generateKey } from './cloud/ssh-client.mjs';
  export default { async fetch(request) {
    const endpoint = await request.json(), key = await generateKey();
    const denied = await executeSsh({...endpoint, fingerprint:'SHA256:'+'B'.repeat(43)},key,{mode:'probe'});
    const result = await executeSsh(endpoint,key,{mode:'probe'});
    return Response.json({denied,result,publicKey:key.publicKey});
  }};` }, bundle:true, write:false, format:'esm', platform:'browser', external:['cloudflare:sockets'] })).outputFiles[0].text;
const server = spawn(process.env.PYTHON ?? 'python', ['-B','-u','-c',String.raw`
import base64, hashlib, socket, json, threading, paramiko
key = paramiko.ECDSAKey.generate()
class Server(paramiko.ServerInterface):
    def check_auth_publickey(self, username, key):
        assert username == 'deploy'
        self.identity = key.get_base64()
        return paramiko.AUTH_SUCCESSFUL
    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED if kind == 'session' else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED
    def check_channel_exec_request(self, channel, command):
        assert command.startswith(b'/usr/bin/python3 -I -c ') and b'PRIVATE KEY' not in command
        self.exec_seen.set()
        return True
with socket.socket() as listener:
    listener.bind(('127.0.0.1',0)); listener.listen(); listener.settimeout(25)
    print(json.dumps(dict(host='127.0.0.1',port=listener.getsockname()[1],username='deploy',
        fingerprint='SHA256:'+base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip('='))))
    for i in range(2):
        conn, _ = listener.accept()
        server = Server(); server.exec_seen = threading.Event()
        with paramiko.Transport(conn) as t:
            t.add_server_key(key)
            try:
                t.start_server(server=server)
            except (EOFError,ConnectionResetError):
                assert i == 0 and not hasattr(server,'identity')
                continue
            ch = t.accept(10)
            if i == 0:
                assert ch is None and not hasattr(server,'identity')
                continue
            assert ch and server.exec_seen.wait(5)
            assert json.load(ch.makefile()) == {'mode':'probe'}
            print(server.identity)
            ch.sendall(b'{"status":"ready"}\n'); ch.send_exit_status(0); ch.shutdown_write(); ch.close()
`], { stdio:['ignore','pipe','inherit'] });
const output = createInterface({input:server.stdout})[Symbol.asyncIterator]();
const mf = new Miniflare(convertV4MiniflareOptions({ name:'ssh-test', modules:true, script, compatibilityDate:'2026-07-30',
  host:'127.0.0.1', port:0, telemetry:{enabled:false}, cf:false }));
try {
  const endpoint = (await output.next()).value;
  assert.ok(endpoint);
  const response = await mf.dispatchFetch('https://ssh.invalid/',{method:'POST',body:endpoint});
  const value = await response.json();
  assert.equal(value.denied.status,'unstarted'); assert.equal(value.result.status,'ready');
  assert.equal(value.publicKey.split(' ')[1], (await output.next()).value);
  console.log('PASS: workerd TCP + SSH, wrong pin rejected before authentication, generated Ed25519 and stdin verified');
} finally { server.kill(); await mf.dispose(); }
