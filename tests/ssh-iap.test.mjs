import test from 'node:test';
import assert from 'node:assert/strict';
import { accountFixture, iap } from './iap-fixture.mjs';
import { serviceIdentity } from '../cloud/ssh-iap-auth.mjs';
import { openIap, relaySocket } from '../cloud/ssh-iap.mjs';

const protocol = 'relay.tunnel.cloudproxy.app';
const frame = (...bytes) => Uint8Array.from(bytes).buffer;
const sid = frame(0,1,0,0,0,1,9);
const data = frame(0,4,0,0,0,2,8,7);
const ack = n => frame(0,7,0,0,0,0,0,0,0,n);
class Relay extends EventTarget {
  readyState = 1;
  sent = [];
  accept() { queueMicrotask(() => this.receive(sid)); }
  receive(data) { this.dispatchEvent(new MessageEvent('message',{ data })); }
  send(value) { this.sent.push(new Uint8Array(value)); }
  close() { this.readyState = 3; }
}

test('IAP signs a short assertion and upgrades only the fixed VM endpoint, then exchanges bounded SSH bytes', async () => {
  const { account, publicKey } = await accountFixture();
  const identity = await serviceIdentity({...account, unused:'discard'});
  assert.deepEqual(Object.keys(identity).sort(),['client_email','private_key','private_key_id']);
  let calls = 0;
  const ws = new Relay();
  const socket = await openIap(iap, identity, async (url, options) => {
    assert.equal(options.redirect,'manual');
    if (++calls === 1) {
      assert.equal(url,account.token_uri); assert.equal(options.method,'POST');
      const form = new URLSearchParams(options.body);
      assert.equal(form.get('grant_type'),'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const [a,b,c] = form.get('assertion').split('.');
      assert.ok(await crypto.subtle.verify('RSASSA-PKCS1-v1_5',publicKey,Buffer.from(c,'base64url'),Buffer.from(`${a}.${b}`)));
      const decode = value => JSON.parse(Buffer.from(value,'base64url'));
      assert.deepEqual(decode(a),{alg:'RS256',typ:'JWT',kid:account.private_key_id});
      const {iat,exp,...claims} = decode(b); assert.equal(exp-iat,300);
      assert.deepEqual(claims,{iss:account.client_email,aud:account.token_uri,scope:'https://www.googleapis.com/auth/cloud-platform'});
      return Response.json({token_type:'Bearer',expires_in:3600,access_token:'only-in-header'});
    }
    const dest = new URL(url);
    assert.equal(dest.origin+dest.pathname,'https://tunnel.cloudproxy.app/v4/connect');
    assert.deepEqual(Object.fromEntries(dest.searchParams),{...iap,port:'22',interface:'nic0',newWebsocket:'True'});
    assert.deepEqual(options.headers,{Upgrade:'websocket',Origin:'bot:iap-tunneler',Authorization:'Bearer only-in-header','Sec-WebSocket-Protocol':protocol});
    return { status:101, webSocket:ws, headers:new Headers({'Sec-WebSocket-Protocol':protocol}) };
  });
  assert.equal(ws.binaryType,'arraybuffer');
  await socket.writable.getWriter().write(new Uint8Array(16385).fill(6));
  assert.equal(ws.sent[0].length,16390); assert.deepEqual([...ws.sent[0].slice(0,6)],[0,4,0,0,64,0]);
  assert.deepEqual([...ws.sent[1]],[0,4,0,0,0,1,6]);
  ws.receive(ack(1)); ws.receive(data); ws.receive(data);
  const reader = socket.readable.getReader();
  for (const n of [2,4]) {
    assert.deepEqual([...(await reader.read()).value],[8,7]);
    assert.deepEqual(ws.sent[1+n/2].buffer,ack(n));
  }
  ws.receive(ack(0)); await assert.rejects(reader.read());
  assert.equal(ws.readyState,3); assert.equal(calls,2);
});

test('IAP refuses untrusted identity, redirect, oversized OAuth, bad token and missing subprotocol without retries', async () => {
  const {account} = await accountFixture();
  for (const patch of [{type:'authorized_user'},{token_uri:'https://fake.invalid/'},{private_key:'bad'},
    {client_email:'other@example.org'},{private_key_id:'bad'},{universe_domain:'other.invalid'}]) {
    await assert.rejects(serviceIdentity({...account,...patch}));
  }
  for (const response of [Response.redirect('https://fake.invalid/'), new Response('x'.repeat(16385)),
    Response.json({access_token:'bad\ntoken',token_type:'Bearer',expires_in:300})]) {
    let calls = 0;
    await assert.rejects(openIap(iap,account,async () => { calls++; return response; }));
    assert.equal(calls,1);
  }
  const ws = new Relay();
  await assert.rejects(openIap(iap,account,async url => url === account.token_uri ?
    Response.json({access_token:'test',token_type:'Bearer',expires_in:300}) : {status:101,webSocket:ws,headers:new Headers()}));
  assert.equal(ws.readyState,3);
});

test('IAP closes on missing or out-of-order SID, malformed data, invalid ACK or disconnect', async () => {
  for (const early of [undefined,data,ack(0),'string',frame(0,1,0,0,0,2,1)]) {
    const ws = new Relay(); ws.accept = () => { if (early) ws.receive(early); };
    await assert.rejects(relaySocket(ws,10)); assert.equal(ws.readyState,3);
  }
  for (const bad of [sid,ack(1),frame(0,4,0,0,0,1,2,3),frame(0,2,0,0,0,1,1),new ArrayBuffer(16391),null]) {
    const ws = new Relay(), socket = await relaySocket(ws);
    if (bad) ws.receive(bad); else ws.dispatchEvent(new Event('close'));
    await assert.rejects(socket.readable.getReader().read());
    await assert.rejects(socket.writable.getWriter().write(new Uint8Array(1)));
    await socket.close(); assert.equal(ws.readyState,3);
  }
});
