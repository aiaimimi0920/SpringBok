// Shared by the trusted publisher, control plane and checkout validator.
const ensure = ok => { if (!ok) throw new Error('invalid SBA pipeline'); };
const hash = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const fields = (value, keys) => ensure(value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(k=>Object.hasOwn(value,k)));
const positive = n => Number.isSafeInteger(n) && n > 0;
export const maxArtifact = 32 * 1024 * 1024;

export function validatePipeline(p) {
  fields(p,['lockDigest','toolchainDigest','argumentsDigest','architecture','modules']);
  ensure([p.lockDigest,p.toolchainDigest,p.argumentsDigest].every(hash) &&
    ['linux-x64','linux-arm64','win32-x64','wasm32','portable'].includes(p.architecture));
  ensure(Array.isArray(p.modules) && p.modules.length && p.modules.length <= 16);
  const prior = new Set();
  for (const row of p.modules) {
    fields(row,['id','kind','version','compatibility','dependsOn']);
    ensure(typeof row.id === 'string' && /^[a-z][a-z0-9-]{1,31}$/.test(row.id) && !prior.has(row.id) &&
      ['runtime','pages','tool','image','data'].includes(row.kind) && hash(row.compatibility) &&
      typeof row.version === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/.test(row.version) &&
      Array.isArray(row.dependsOn) && new Set(row.dependsOn).size === row.dependsOn.length && row.dependsOn.every(id=>prior.has(id)));
    prior.add(row.id);
  }
}

export function validateArtifacts(p, artifacts) {
  const software = p.modules.filter(m=>m.kind !== 'data');
  ensure(Array.isArray(artifacts) && artifacts.length === software.length);
  let size = 0;
  artifacts.forEach((row,i)=>{
    fields(row,['id','sha256','size']);
    ensure(row.id === software[i].id && hash(row.sha256) && positive(row.size) && row.size <= maxArtifact);
    size += row.size;
  });
  ensure(size <= 128 * 1024 * 1024);
}

export function validateExecution(p, plan, action) {
  fields(plan,['buildKey','runId','artifacts','skip','observationDigest']);
  ensure(hash(plan.buildKey) && positive(plan.runId));
  validateArtifacts(p,plan.artifacts);
  ensure(Array.isArray(plan.skip) && new Set(plan.skip).size === plan.skip.length &&
    (plan.skip.length ? action === 'update' && hash(plan.observationDigest) : plan.observationDigest === null));
  for (const id of plan.skip) {
    const m = p.modules.find(row=>row.id === id);
    ensure(m && m.dependsOn.every(key=>plan.skip.includes(key)));
  }
}

export async function hashBytes(bytes) {
  const digest = await crypto.subtle.digest('SHA-256',bytes);
  return [...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,'0')).join('');
}

// This scheduler accepts only preparation callbacks. No writer is entered until
// every preparation has settled, including siblings of a failed operation.
export async function prepareModules(p, skip, prepare, signal) {
  const pending = new Set(p.modules.filter(m=>!skip.includes(m.id)).map(m=>m.id));
  const outputs = new Map();
  while (pending.size) {
    signal?.throwIfAborted();
    const wave = p.modules.filter(m=>pending.has(m.id) && m.dependsOn.every(id=>!pending.has(id))).slice(0,3);
    ensure(wave.length);
    const settled = await Promise.allSettled(wave.map(async m=>prepare(m,new Map(outputs),signal)));
    const failure = settled.find(r=>r.status === 'rejected');
    if (failure) throw failure.reason;
    wave.forEach((m,i)=>{pending.delete(m.id);outputs.set(m.id,settled[i].value);});
  }
  signal?.throwIfAborted();
  return outputs;
}
