import { canonicalSba, exactSba, requireSba, sbaDigest } from '../../cloud/sba-control.mjs';

const task = id => typeof id==='string' && /^dc-[a-f0-9]{32}$/.test(id);
const digest = id => typeof id==='string' && /^[a-f0-9]{64}$/.test(id);
const validRun = n => Number.isSafeInteger(n) && n>0;
const same = (a,b) => canonicalSba(a)===canonicalSba(b);
const stateKey='_sba/control-v1.json', stableKey='manifests/stable.json';

async function read(bucket,key,max=16384) {
  const row=await bucket.get(key);
  requireSba(row && row.size>0 && row.size<=max && /^"[0-9a-f]{32}"$/.test(row.httpEtag));
  const raw=new TextDecoder('utf-8',{fatal:true}).decode(await row.arrayBuffer());
  const value=JSON.parse(raw);
  if(key!==stableKey) requireSba(raw===canonicalSba(value));
  return {value,etag:row.httpEtag,hash:await sbaDigest(raw)};
}

// Only the terminal confirmation has an owner. A busy suite writer is never transferred.
async function snapshot(bucket,config,parent,sourceSha,verifyEdge) {
  const state=await read(bucket,stateKey), s=state.value;
  exactSba(s,['schemaVersion','identity','inventoryDigest','revision','active','writer','retired']);
  requireSba(s.schemaVersion===1 && s.writer===null && s.retired===false && /^[0-9a-f]{32}$/.test(s.revision) &&
    s.inventoryDigest===config.inventoryDigest && s.active.sourceSha===sourceSha &&
    same(s.identity,{repository:'aiaimimi0920/easyproxy',environment:config.environment,accountId:config.accountId,
      bucket:config.bucketName,purpose:'production'}));
  const stable=await read(bucket,stableKey,262144),run=stable.value.run_id;
  requireSba(typeof run==='string' && /^[0-9a-f]{32}$/.test(run));
  const base=`_sba/operations/${run}/`;
  const [attestation,proof,audit]=await Promise.all(['deployment-result','business-result','aggregator-audit-result']
    .map(name=>read(bucket,base+name+'.json')));
  const a=attestation.value,p=proof.value;
  requireSba(a.parentTaskId===parent.parentTaskId && a.inventory===config.inventoryDigest && a.state===state.hash &&
    same(a.release,s.active) && a.proof===proof.hash && digest(a.tag) && digest(p.receipt) && digest(p.mac) &&
    p.run===run && p.manifest===stable.hash && p.etag===stable.etag && p.audit===audit.hash && digest(p.live) &&
    audit.value.cleanupConfirmed===true && audit.value.operationId===run && audit.value.compatProbeOk===true &&
    audit.value.invalidUriCount===0 && same(a.checks,['backup-created','data-preserved','service-ready','suite-published']));
  await verifyEdge(s.active);
  const lockDigest=await sbaDigest([state.hash,state.etag,stable.hash,stable.etag,attestation.hash,parent.inventoryDigest]);
  const versions=await Promise.all(config.inventory.map(async item=>({key:item.key,versionDigest:await sbaDigest([lockDigest,item])})));
  async function unchanged() {
    const [control,manifest]=await Promise.all([read(bucket,stateKey),read(bucket,stableKey,262144)]);
    requireSba(same(control,state) && same(manifest,stable));
  }
  await unchanged();
  return {base,unchanged,observation:{writer:null,lockDigest,versions,disposition:'committed',quiescent:true,rollbackSha:null}};
}

export async function confirmation(action,input,config,bucket,verifyEdge) {
  const inspect=action==='inspect', parent=inspect?input.parent:input.context;
  requireSba((inspect || action==='transfer') && bucket && input.repository.toLowerCase()==='aiaimimi0920/easyproxy' &&
    /^[a-f0-9]{40}$/.test(input.sourceSha) && task(parent.instanceId) && parent.instanceId===config.instanceId &&
    task(parent.parentTaskId) && parent.instanceId!==parent.parentTaskId && validRun(parent.parentRunId) &&
    [parent.requestDigest,parent.resultDigest,parent.journalDigest,config.approvedEdgeSha256].every(digest) &&
    config.inventory.length===7 && await sbaDigest(config.inventory)===parent.inventoryDigest);
  if(inspect) {
    const {events}=input;
    requireSba(input.environment===config.environment && same(input.inventory,config.inventory) &&
      [1,2].includes(events.length) && ['publish-edge-code','rebind-and-refresh'].includes(events[0].id) &&
      events[0].status==='started' && events[0].effects==='POSSIBLE' && events.every(e=>e.id===events[0].id) &&
      (events.length===1 || ['unknown','succeeded'].includes(events[1].status)));
  } else {
    requireSba(parent.mode==='recover' && task(input.taskId) && ![parent.parentTaskId,parent.instanceId].includes(input.taskId) &&
      validRun(input.runId) && input.runId!==parent.parentRunId);
  }
  const {base,observation,unchanged}=await snapshot(bucket,config,parent,input.sourceSha,verifyEdge);
  const key=base+'confirmation-owner.json';
  requireSba(await bucket.head(key)===null && await bucket.head(base+'confirmation-closed.json')===null);
  if(inspect)return observation;
  const {mode,stage,completed,versions,lockDigest,evidenceDigest,...identity}=parent;
  requireSba(lockDigest===observation.lockDigest && same(versions,observation.versions) &&
    evidenceDigest===await sbaDigest({parent:identity,observation}));
  const claim={writer:input.taskId,context:await sbaDigest(parent)};
  const created=await bucket.put(key,canonicalSba(claim),{onlyIf:{etagDoesNotMatch:'*'}});
  requireSba(created && same((await read(bucket,key)).value,claim));
  await unchanged();
  return {writer:input.taskId,priorDigest:lockDigest,lockDigest:await sbaDigest(claim)};
}
