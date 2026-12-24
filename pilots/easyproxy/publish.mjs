import { createGithubExecutor } from '../../src/sba/github.mjs';
import { hashBytes } from '../../src/sba/pipeline.mjs';
import { preflightRule, verifyPreflight } from '../../cloud/deployment-preflight.mjs';
import { exactSba, requireSba, sbaDigest } from '../../cloud/sba-control.mjs';
import { publishBuild } from '../../sdk/builds.mjs';
import { edge } from './engine.mjs';

// Operator-side only. The trusted caller supplies reviewed pins and the bytes
// of a local, independently built bundle. Never import or execute candidate JS.
export async function publishEdge({rule, sourceSha, expectedSha256, approvedRunId, pipelineDigest, client, bucket, bytes}) {
  requireSba(rule.repository.toLowerCase()==='aiaimimi0920/easyproxy' && rule.repositoryId===1222277215 &&
    rule.workflowId===396627278 && /^[0-9a-f]{40}$/.test(sourceSha) && /^[0-9a-f]{40}$/.test(rule.workflowBlobSha) &&
    bytes instanceof Uint8Array && bytes.length>0 && bytes.length<=3*1024*1024);
  const bundle=Uint8Array.from(bytes);
  requireSba(await hashBytes(bundle)===expectedSha256);
  const manifest=await client.readManifest(sourceSha);
  const {pipeline}=manifest;
  requireSba(manifest.id==='easyproxy-cloud' && manifest.schemaVersion===3 && pipeline?.architecture==='linux-x64' &&
    pipeline.modules.length===1 && pipeline.modules[0].id===edge.id && pipeline.modules[0].kind==='runtime' &&
    pipeline.modules[0].version===edge.version && pipeline.modules[0].compatibility===edge.compatibility &&
    await sbaDigest(pipeline)===pipelineDigest);
  const evidence=await client.preflightEvidence(sourceSha,rule.workflowId);
  const {repositoryId,workflowId,workflowBlobSha,runId}=verifyPreflight(rule,sourceSha,evidence);
  requireSba(runId===approvedRunId);
  const artifact=await client.preflightArtifact(runId,'edge.mjs');
  requireSba(artifact.expired===false && artifact.digest===`sha256:${expectedSha256}` && artifact.size_in_bytes===bundle.length &&
    artifact.workflow_run?.id===runId && artifact.workflow_run.repository_id===repositoryId &&
    artifact.workflow_run.head_repository_id===repositoryId && artifact.workflow_run.head_sha===sourceSha);
  const identity={repository:rule.repository,sourceSha,repositoryId,workflowId,workflowBlobSha,runId,pipeline};
  return publishBuild(bucket,identity,{[edge.id]:bundle});
}

// A separate, non-routed operator binding. The body is only bytes: it cannot
// select a run, repository, destination, credentials or an expected checksum.
export default {
  async fetch(request,env) {
    try {
      requireSba(request.method==='POST' && request.url==='https://publisher.invalid/edge' &&
        request.headers.get('content-type')==='application/octet-stream' && request.body);
      const approval=JSON.parse(env.EP_APPROVAL);
      exactSba(approval,['sourceSha','expectedSha256','approvedRunId','pipelineDigest']);
      const rule=preflightRule(env.SBA_PREFLIGHT_POLICY,'aiaimimi0920/EasyProxy');
      requireSba(rule && typeof env.SBA_BUILD_GITHUB_READ_TOKEN==='string' && env.SBA_BUILD_GITHUB_READ_TOKEN);
      const client=createGithubExecutor({...JSON.parse(env.SBA_EXECUTOR_GITHUB),applicationRepository:rule.repository},
        {token:env.SBA_BUILD_GITHUB_READ_TOKEN});
      const bytes=new Uint8Array(3*1024*1024);
      let size=0;
      const reader=request.body.getReader();
      try {
        for (;;) {
          const {done,value}=await reader.read(); if(done)break;
          requireSba(size+value.length<=bytes.length);
          bytes.set(value,size);size+=value.length;
        }
      } finally { await reader.cancel(); }
      const buildKey=await publishEdge({...approval,rule,client,bucket:env.SBA_BUILDS,bytes:bytes.subarray(0,size)});
      return Response.json({buildKey});
    } catch { return new Response(null,{status:403}); }
  }
};
