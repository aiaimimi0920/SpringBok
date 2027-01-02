import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { policy } from './sba-fixture.mjs';

export const apiOrigin = 'https://deployment.example.invalid';
export const flags = { ENABLE_SSH_PUSH:'yes', ENABLE_CONNECTIONS:'yes', SBA_API_ORIGIN:apiOrigin,
  ENABLE_SBA:'yes', SBA_POLICY:JSON.stringify(policy), SBA_GITHUB_TOKEN:'synthetic-fixture-token' };

export async function provision(f, endpoint, installKey = () => {}) {
  const token = f.jwt(), { csrf, ownerId } = (await f.call('/api/admin/state',{token})).json();
  async function admin(op,body,status=200) {
    const r = await f.call('/api/admin/ssh'+op,{token,body,headers:{ 'x-csrf-token':csrf }});
    assert.equal(r.status,status,op); return r.json();
  }
  const host = await admin('/generate',endpoint);
  await installKey(host.publicKey);
  const verified = await admin('/verify',{id:host.id,revision:1});
  assert.equal(verified.status,'ready');
  const key = 'sbk_'+randomBytes(32).toString('hex');
  const grant = { ownerActor:ownerId, keySha256:createHash('sha256').update(key).digest('hex'), issuedAt:Date.now()-1000, expiresAt:null };
  let csrfToken;
  async function call(op,body,status=200,headers={}) {
    const route = op.startsWith('/') ? op : '/ssh/'+op;
    const response = await f.mf.dispatchFetch(apiOrigin+'/api/v1'+route, {
      method:body === undefined ? 'GET' : 'POST', headers:{ authorization:'Bearer '+key,
        ...(body === undefined ? {} : { origin:apiOrigin, 'content-type':'application/json', 'x-csrf-token':csrfToken }), ...headers },
      body:JSON.stringify(body) });
    const text = await response.text();
    for (const secret of [key,grant.keySha256,host.publicKey,endpoint.fingerprint,endpoint.host,'PRIVATE KEY','"sealed"',
      'serviceAccount','"username"','"fingerprint"',f.bindings.CONNECTIONS_ENCRYPTION_KEY,f.bindings.SBA_GITHUB_TOKEN].filter(Boolean)) assert.ok(!text.includes(secret));
    assert.equal(response.status,status,`${route}: ${response.status} ${JSON.parse(text).error ?? ''}`);
    assert.equal(response.headers.get('cache-control'),'no-store');
    const value = JSON.parse(text);
    if (op === '/session') csrfToken = value.csrf;
    return value;
  }
  async function configure(sshTargets, changes={}) {
    f.bindings.SBA_DEPLOYMENT_API = JSON.stringify({ ...grant,sshTargets,...changes }); await f.restart();
  }
  const vault = async () => { const ns = await f.mf.getDurableObjectNamespace('CONNECTIONS'); return ns.get(ns.idFromName(`connections/v1/${ownerId}`)); };
  return { admin, host, configure, call, vault, grant, key };
}
export const ref = ({ taskId,instanceId,previousTaskId }) => ({ taskId,instanceId,previousTaskId });
export const ticket = ({ plan,expiresAt,confirmation }, credentials=null) => ({ plan,expiresAt,confirmation,credentials });
