import { createGithubExecutor } from '../src/sba/github.mjs';
import { openToken } from './connections-crypto.mjs';
import { exactSba, requirePlan, requireSba, sbaPolicy } from './sba-control.mjs';
import { applicationRepository, serviceRepository } from './service-catalog.mjs';

const positive = value => Number.isSafeInteger(value) && value > 0;
const path = '.github/workflows/sba-preflight.yml';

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
      exactSba(rule, ['repository', 'repositoryId', 'workflowId', 'workflowBlobSha']);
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

export async function withPreflight(vault, owner, reference, application) {
  const { repository, sourceSha } = application;
  const rule = preflightRule(vault.env.SBA_PREFLIGHT_POLICY, repository);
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
