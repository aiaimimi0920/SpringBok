import { canonicalSba, exactSba, requireSba, sbaDigest } from '../cloud/sba-control.mjs';
import { validatePipeline, validateArtifacts, hashBytes, maxArtifact } from '../src/sba/pipeline.mjs';

// Private R2 binding. Only a trusted publisher may write this namespace. It
// derives the identity from the verified run, not from an uploaded archive.
export async function buildKey(identity) {
  exactSba(identity,['repository','sourceSha','repositoryId','workflowId','workflowBlobSha','runId','pipeline']);
  validatePipeline(identity.pipeline);
  requireSba(typeof identity.repository==='string' && /^[\w.-]+\/[\w.-]+$/.test(identity.repository) &&
    [identity.sourceSha,identity.workflowBlobSha].every(s=>typeof s==='string' && /^[a-f0-9]{40}$/.test(s)) &&
    [identity.repositoryId,identity.workflowId,identity.runId].every(n=>Number.isSafeInteger(n) && n>0));
  return sbaDigest(identity);
}

export async function publishBuild(bucket, identity, files) {
  const key=await buildKey(identity), software=identity.pipeline.modules.filter(m=>m.kind!=='data');
  exactSba(files,software.map(m=>m.id));
  const artifacts=[];
  for (const {id} of software) {
    const bytes=files[id];
    requireSba(bytes instanceof Uint8Array && bytes.length && bytes.length<=maxArtifact);
    artifacts.push({id,sha256:await hashBytes(bytes),size:bytes.length});
  }
  validateArtifacts(identity.pipeline,artifacts);
  const condition={onlyIf:{etagDoesNotMatch:'*'}};
  for (const row of artifacts) {
    const stored=await bucket.put(`objects/${row.sha256}`,files[row.id],{...condition,sha256:row.sha256});
    if (!stored) await readArtifact(bucket,row);
  }
  // Index last. A duplicate is accepted only for exactly the same artifact set.
  const index=canonicalSba({identity,artifacts});
  if (!await bucket.put(`builds/${key}`,index,condition)) {
    requireSba(canonicalSba(await readBuild(bucket,identity))===canonicalSba(artifacts));
  }
  return key;
}

export async function readBuild(bucket,identity) {
  const index=await bucket.get(`builds/${await buildKey(identity)}`);
  requireSba(index && index.size<=32768);
  const value=await index.json();
  exactSba(value,['identity','artifacts']);
  requireSba(canonicalSba(identity)===canonicalSba(value.identity));
  validateArtifacts(identity.pipeline,value.artifacts);
  return value.artifacts;
}

async function readArtifact(bucket,row) {
  const file=await bucket.get(`objects/${row.sha256}`);
  requireSba(file?.size===row.size);
  const bytes=new Uint8Array(await file.arrayBuffer());
  requireSba(await hashBytes(bytes)===row.sha256);
  return bytes;
}

// Also usable by a scheduled refresh with the pinned, approved release identity.
export async function loadArtifact(bucket,identity,id) {
  const row=(await readBuild(bucket,identity)).find(m=>m.id===id);
  requireSba(row);
  return readArtifact(bucket,row);
}
