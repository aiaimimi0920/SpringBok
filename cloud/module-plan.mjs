import { buildKey, readBuild } from '../sdk/builds.mjs';
import { businessCall, isDigest } from './engine-adapter.mjs';
import { canonicalSba, exactSba, requireSba, requirePlan, sbaDigest } from './sba-control.mjs';
import { deploymentRule } from './deployment-preflight.mjs';

export function buildIdentity(application) {
  const {repository,sourceSha,manifest:{pipeline},preflight}=application;
  requirePlan(preflight && preflight.sourceSha===sourceSha,'preflight-required');
  const {repositoryId,workflowId,workflowBlobSha,runId}=preflight;
  return {repository,sourceSha,repositoryId,workflowId,workflowBlobSha,runId,pipeline};
}

export async function modulePlan(env,plan) {
  const {application,operation,policy}=plan, identity=buildIdentity(application);
  const rule=deploymentRule(env.SBA_PREFLIGHT_POLICY,application,policy.environment);
  requirePlan(rule && ['repositoryId','workflowId','workflowBlobSha'].every(k=>rule[k]===identity[k]) &&
    Date.now()-application.preflight.createdAt<=86400000,'preflight-required');
  let artifacts;
  try { artifacts=await readBuild(env.SBA_BUILDS,identity); } catch { throw new Error('build-proof-unavailable'); }
  const key=await buildKey(identity), result={buildKey:key,runId:identity.runId,artifacts,skip:[],observationDigest:null};
  // An operator can exclude one target from a shared, application-specific engine.
  // Decide before contacting it: a failed observation must never fall back to full.
  if (operation?.action!=='update' || operation.domainMigration || !env.SBA_ENGINE || rule.moduleMode==='full') return result;
  const modules=identity.pipeline.modules;
  const input={instanceId:operation.instanceId,previousTaskId:operation.previousTaskId,previousResultDigest:operation.previousResultDigest,
    repository:application.repository,sourceSha:application.sourceSha,environment:policy.environment,
    configurationDigest:await sbaDigest(plan.configuration),buildKey:key,modules,artifacts};
  const live=await businessCall(env,'modules',input);
  requireSba(Array.isArray(live) && live.length===modules.length);
  for (const [i,m] of modules.entries()) {
    const row=live[i];
    if (row===null) continue;
    exactSba(row,['id','version','compatibility','sha256','verified']);
    requireSba(row.id===m.id && typeof row.verified==='boolean' && isDigest(row.compatibility) &&
      typeof row.version==='string' && row.version.length<=40 && (m.kind==='data'?row.sha256===null:isDigest(row.sha256)));
    if (row.verified && row.version===m.version && row.compatibility===m.compatibility &&
      (m.kind==='data' || row.sha256===artifacts.find(a=>a.id===m.id).sha256) &&
      m.dependsOn.every(id=>result.skip.includes(id))) result.skip.push(m.id);
  }
  if (result.skip.length) result.observationDigest=await sbaDigest({input,live});
  return result;
}

export async function recheckModules(env,plan) {
  if (plan.application.executionPlan && ['deploy','update'].includes(plan.operation?.action??'deploy'))
    requireSba(canonicalSba(await modulePlan(env,plan))===canonicalSba(plan.application.executionPlan));
}
