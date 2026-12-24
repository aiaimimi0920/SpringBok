import { createGithubExecutor } from '../src/sba/github.mjs';
import { openToken } from './connections-crypto.mjs';
import { exactSba, requirePlan, requireSba, sbaPolicy } from './sba-control.mjs';
import { applicationRepository, serviceRepository } from './service-catalog.mjs';
import { connectionReference } from './deployment-contract.mjs';

const positive = value => Number.isSafeInteger(value) && value > 0;
const path = '.github/workflows/sba-preflight.yml';
const validEnvironment = value => typeof value === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(value);

// Trust is configured by the operator, never by a candidate commit or plan input.
export function preflightRule(raw, repository) {
  if (raw === undefined) return null;
  try {
    requireSba(typeof raw === 'string' && raw.length <= 32768);
    const policy = JSON.parse(raw);
    exactSba(policy, ['mode', 'repositories']);
    requireSba(['required', 'selected'].includes(policy.mode) && Array.isArray(policy.repositories) &&
      policy.repositories.length > 0 && policy.repositories.length <= 100);
    const names = new Set(), ids = new Set();
    for (const rule of policy.repositories) {
      const scoped = Object.hasOwn(rule,'environment');
      const multi = Object.hasOwn(rule,'environments');
      const explicitMode = Object.hasOwn(rule, 'moduleMode');
      exactSba(rule, ['repository', 'repositoryId', 'workflowId', 'workflowBlobSha',
        ...(scoped ? ['environment'] : multi ? ['environments'] : []), ...(explicitMode ? ['moduleMode'] : [])]);
      requireSba(!explicitMode || (scoped && rule.moduleMode === 'full'));
      requireSba(!multi || (policy.mode === 'selected' && Array.isArray(rule.environments) &&
        rule.environments.length > 0 && rule.environments.length <= 32 && rule.environments.every(validEnvironment) &&
        new Set(rule.environments).size === rule.environments.length));
      requireSba(!scoped || (policy.mode === 'selected' && validEnvironment(rule.environment)));
      requireSba(serviceRepository(rule.repository) && positive(rule.repositoryId) && positive(rule.workflowId) &&
        typeof rule.workflowBlobSha === 'string' && /^[a-f0-9]{40}$/.test(rule.workflowBlobSha) &&
        !names.has(rule.repository.toLowerCase()) && !ids.has(rule.repositoryId));
      names.add(rule.repository.toLowerCase()); ids.add(rule.repositoryId);
    }
    const rule = policy.repositories.find(row => row.repository.toLowerCase() === repository.toLowerCase());
    requireSba(rule || policy.mode === 'selected');
    return rule ?? null;
  } catch { throw new Error('preflight-policy-invalid'); }
}

export function verifyPreflight(rule, sourceSha, { blob, runs }, now = Date.now()) {
  const match = value => value?.id === rule.repositoryId && typeof value.full_name === 'string' &&
    value.full_name.toLowerCase() === rule.repository.toLowerCase();
  requirePlan(blob === rule.workflowBlobSha, 'preflight-workflow-mismatch');
  requirePlan(Array.isArray(runs?.workflow_runs) && runs.workflow_runs.length === 1 && positive(runs.total_count), 'preflight-required');
  const [run] = runs.workflow_runs;
  requirePlan(positive(run?.id) && run.workflow_id === rule.workflowId && run.path === path &&
    run.event === 'workflow_dispatch' && run.head_sha === sourceSha && run.run_attempt === 1 &&
    match(run.repository) && match(run.head_repository) && Array.isArray(run.pull_requests) && !run.pull_requests.length,
  'preflight-workflow-mismatch');
  requirePlan(run.status === 'completed' && run.conclusion === 'success', 'preflight-not-passed');
  const started = typeof run.created_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(run.created_at)
    ? Date.parse(run.created_at) : NaN;
  requirePlan(started <= now && now - started <= 86400000 &&
    new Date(started).toISOString().replace('.000Z', 'Z') === run.created_at, 'preflight-expired');
  return { repositoryId: rule.repositoryId, workflowId: rule.workflowId, workflowBlobSha: blob,
    sourceSha, runId: run.id, createdAt: started };
}

// Discovery and the publisher verify repository identity. Deployment additionally
// checks the actual target, both at planning and when validating the signed plan.
export function deploymentRule(raw, application, environment) {
  const rule = preflightRule(raw, application.repository);
  if (!rule?.environment && !rule?.environments) return rule;
  requireSba(validEnvironment(environment));
  if (rule.environment === environment || rule.environments?.includes(environment)) return rule;
  requirePlan(!application.manifest.pipeline, 'preflight-required');
  return null;
}

export async function withPreflight(vault, owner, reference, application, environment) {
  const { repository, sourceSha } = application;
  const rule = deploymentRule(vault.env.SBA_PREFLIGHT_POLICY, application, environment);
  if (!rule) return application;
  const { row, sealed } = vault.activeConnection(reference.id, reference.revision);
  requireSba(applicationRepository(row, repository) === repository);
  const token = await openToken(vault.env.CONNECTIONS_ENCRYPTION_KEY, owner, row, sealed);
  const client = createGithubExecutor({ ...sbaPolicy(vault.env).github, applicationRepository: repository }, { token });
  let evidence;
  try { evidence = await client.preflightEvidence(sourceSha, rule.workflowId); }
  catch { throw new Error('preflight-unavailable'); }
  vault.activeConnection(reference.id, reference.revision);
  return { ...application, preflight: verifyPreflight(rule, sourceSha, evidence) };
}

export async function ensurePreflight(vault,owner,input) {
  exactSba(input,['github','repository','sourceSha']);
  requireSba(vault.env.ENABLE_SBA_PREFLIGHT_DISPATCH==='yes');
  const {github,repository,sourceSha}=input;
  connectionReference(github);
  await vault.deploymentDraft(owner,{...input,action:'application'});
  const rule=preflightRule(vault.env.SBA_PREFLIGHT_POLICY,repository);
  requireSba(rule);
  const {row,sealed}=vault.activeConnection(github.id,github.revision);
  const token=await openToken(vault.env.CONNECTIONS_ENCRYPTION_KEY,owner,row,sealed);
  const client=createGithubExecutor({...sbaPolicy(vault.env).github,applicationRepository:repository},{token});
  const proof=await client.preflightEvidence(sourceSha,rule.workflowId);
  requireSba(proof.blob===rule.workflowBlobSha);
  const latest=proof.runs.workflow_runs;
  requireSba(Array.isArray(latest) && (latest.length===1 || (!latest.length && proof.runs.total_count===0)));
  if (latest.length) {
    try {return {status:'passed',proof:verifyPreflight(rule,sourceSha,proof)};}
    catch(error) {
      if(error.message==='preflight-not-passed')return {status:latest[0].status==='completed'?'failed':'pending',runId:latest[0].id};
      if(error.message!=='preflight-expired' || !(Date.parse(latest[0].created_at)<Date.now()-86400000))throw error;
    }
  }
  return client.dispatchPreflight(rule,sourceSha,()=>vault.ctx.storage.transactionSync(()=>{
    vault.activeConnection(github.id,github.revision);
    const sql=vault.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS preflight_dispatch (identity TEXT PRIMARY KEY,created INTEGER NOT NULL)');
    const key=[rule.repositoryId,rule.workflowId,sourceSha,latest[0]?.id??0].join('/');
    if(sql.exec('SELECT 1 FROM preflight_dispatch WHERE identity=?',key).toArray().length)return false;
    requireSba(sql.exec('SELECT COUNT(*) AS n FROM preflight_dispatch').one().n<10000);
    sql.exec('INSERT INTO preflight_dispatch VALUES(?,?)',key,Date.now());return true;
  }));
}
