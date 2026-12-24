import { hashBytes } from '../../src/sba/pipeline.mjs';
import { exactSba, requireSba, sbaDigest } from '../../cloud/sba-control.mjs';
import { confirmation } from './confirmation.mjs';

// Independently reviewed module ABI. Never take a target, ABI or credential from the caller.
export const edge = Object.freeze({ id: 'edge-code', version: '1',
  compatibility: 'a558267e76fb10288e5e5235385246363e5a1c97f616dd8e1c967f0df31ae0f1' });
const maxBytes = 3 * 1024 * 1024;
const hex = (s, n) => typeof s === 'string' && s.length === n && /^[a-f0-9]+$/.test(s);

async function limited(response, max) {
  requireSba(response.status === 200 && response.body && !response.redirected);
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength; requireSba(size <= max); chunks.push(value);
    }
  } finally { await reader.cancel(); }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

export async function observeEdge(config, token, transport = fetch, release = null) {
  const {accountId, workerName, bucketName, inventoryDigest} = config;
  requireSba(hex(accountId,32) && hex(inventoryDigest,64) && typeof token === 'string' && token &&
    [workerName,bucketName].every(name => typeof name === 'string' && /^[a-z][a-z0-9-]{1,61}[a-z0-9]$/.test(name)));
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${workerName}`;
  const get = suffix => transport(url + suffix, {redirect:'manual',signal:AbortSignal.timeout(8000),
    headers:{authorization:`Bearer ${token}`}});
  const settings = async () => {
    const raw = await limited(await get('/settings'),65536);
    const {success,result} = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
    requireSba(success === true && result.compatibility_date === '2025-01-15' && result.observability?.enabled === true &&
      Array.isArray(result.bindings) && result.bindings.length === 5 && Array.isArray(result.tags));
    const b = new Map(result.bindings.map(row => [row.name,row]));
    requireSba(b.size === 5 && b.get('AGGREGATOR_STORE')?.type === 'r2_bucket' &&
      b.get('AGGREGATOR_STORE').bucket_name === bucketName && b.get('ECH_TOKEN')?.type === 'secret_text');
    const text = name => { const row=b.get(name); requireSba(row?.type==='plain_text' && typeof row.text==='string');return row.text; };
    const sha=text('SBA_RELEASE_SHA'), version=text('SBA_RELEASE_VERSION');
    requireSba(text('SBA_PURPOSE') === 'production' && hex(sha,40) && /^\d+\.\d+\.\d+$/.test(version) &&
      JSON.stringify([...result.tags].sort()) === JSON.stringify([`easyproxy-sba:${inventoryDigest}`,`easyproxy-sha:${sha}`,`easyproxy-version:${version}`]));
    return {sha,version};
  };
  const before=await settings(), raw=await limited(await get(''),maxBytes + 8192);
  const boundary = /^--([0-9a-f]{1,128})\r\n/.exec(new TextDecoder().decode(raw.subarray(0,134)))?.[1];
  requireSba(boundary);
  const sha256 = await hashBytes(singleModule(raw,boundary));
  const after=await settings();
  requireSba(before.sha===after.sha && before.version===after.version);
  if (release) requireSba(after.sha===release.sourceSha && after.version===release.applicationVersion &&
    sha256===config.approvedEdgeSha256);
  return { ...edge, sha256, verified:true };
}

// The provider returns a form field, not a File. formData() normalizes CRLF;
// check the exact envelope and hash the original octets instead.
export function singleModule(raw,boundary) {
  const body=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw);
  const head=`--${boundary}\r\nContent-Disposition: form-data; name="edge.mjs"\r\n\r\n`;
  const tail=`\r\n--${boundary}--\r\n`;
  requireSba(body.startsWith(head) && body.endsWith(tail) && body.indexOf(`\r\n--${boundary}`)===body.length-tail.length);
  const result=raw.subarray(head.length,raw.length-tail.length);
  requireSba(result.length>0 && result.length<=maxBytes);
  return result;
}

export async function modules(input, config, token, transport) {
  requireSba(typeof input.repository==='string' && input.repository.toLowerCase()==='aiaimimi0920/easyproxy' &&
    /^dc-[0-9a-f]{32}$/.test(config.instanceId) && config.instanceId===input.instanceId &&
    config.environment===input.environment && hex(config.configurationDigest,64) && config.configurationDigest===input.configurationDigest &&
    Array.isArray(input.modules) && input.modules.length===1 && input.modules[0].id===edge.id && input.modules[0].kind==='runtime');
  return [await observeEdge(config,token,transport)];
}

// Each slot is independently provisioned. No caller-selected binding, token or bucket.
export function selectTarget(env, instanceId) {
  const slots = ['', 'PRODUCTION_'].filter(prefix=>env[`EP_${prefix}TARGET`]).map(prefix=>({
    config:JSON.parse(env[`EP_${prefix}TARGET`]), token:env[`EP_${prefix}WORKER_READ_TOKEN`],
    bucket:env[`EP_${prefix}STORE`]
  }));
  for (const key of ['instanceId','environment','bucketName','workerName'])
    requireSba(new Set(slots.map(s=>s.config[key])).size===slots.length);
  const slot=slots.find(s=>s.config.instanceId===instanceId);
  requireSba(slot && /^dc-[0-9a-f]{32}$/.test(instanceId));
  return slot;
}

export default {
  async fetch(request, env) {
    try {
      const action=['modules','inspect','transfer'].find(a=>request.url===`https://engine.invalid/${a}`);
      requireSba(request.method==='POST' && action &&
        request.headers.get('content-type')==='application/json');
      const envelope = await request.json();
      exactSba(envelope,['nonce','binding','input']);
      const {nonce,binding,input}=envelope;
      requireSba(typeof nonce==='string' && /^[a-f0-9-]{36}$/.test(nonce) && binding===await sbaDigest(input));
      const id=action==='modules'?input.instanceId:action==='inspect'?input.parent.instanceId:input.context.instanceId;
      const {config,token,bucket}=selectTarget(env,id);
      const output=action==='modules'?await modules(input,config,token):
        await confirmation(action,input,config,bucket,release=>observeEdge(config,token,fetch,release));
      return Response.json({nonce,binding,output});
    } catch { return new Response(null,{status:403}); }
  }
};
