import { openToken } from './connections-crypto.mjs';
import { readJson, verifyConnection } from './connections-provider.mjs';
import { accountStub } from './connected-store.mjs';
import { deploymentIdentities, deploymentKeys } from './deployment-ownership.mjs';
import { parallelScope } from './deployment-lanes.mjs';
import { reviewTargets } from './connected-api.mjs';

// Run in the owner's vault. Neither provider responses nor tokens cross the RPC boundary.
export async function checkConnections(vault, owner, refs) {
  vault.guard(owner);
  const reads = new Map();
  async function readable(ref) {
    try {
      const { row, sealed } = vault.activeConnection(ref.id, ref.revision);
      const token = await openToken(vault.env.CONNECTIONS_ENCRYPTION_KEY, owner, row, sealed);
      const result = await verifyConnection(row, token);
      vault.activeConnection(ref.id, ref.revision);
      return result.ok ? 'readable' : 'unconfirmed';
    } catch { return 'unconfirmed'; }
  }
  return Promise.all(Object.entries(refs).map(async ([role, ref]) => {
    const key = `${ref.id}/${ref.revision}`;
    if (!reads.has(key)) reads.set(key, readable(ref));
    return { role, status: await reads.get(key) };
  }));
}

async function executorStatus(env, github) {
  const base = `https://api.github.com/repos/${github.repository}`;
  try {
    const [repo, workflow, tag] = await Promise.all(['', `/actions/workflows/${github.workflowId}`, `/git/ref/tags/${github.ref}`]
      .map(path => readJson(base + path, env.SBA_GITHUB_TOKEN, true)));
    if (repo.id !== github.repositoryId || repo.full_name?.toLowerCase() !== github.repository.toLowerCase() ||
        workflow.id !== github.workflowId || workflow.path !== github.workflowPath || tag.ref !== `refs/tags/${github.ref}` ||
        tag.object?.type !== 'commit' || tag.object.sha !== github.executorSha) return 'mismatch';
    return repo.archived === false && repo.disabled === false && workflow.state === 'active' ? 'ready' : 'disabled';
  } catch { return 'unconfirmed'; }
}

async function targetStatus(env, vault, owner, plan, accounts) {
  try {
    const ids = accounts ?? await reviewTargets(env, vault, owner, plan);
    const scope = ids.length === 1 ? parallelScope(plan) : null;
    const rows = await Promise.all(ids.map(id => {
      const keys = [`environment:${plan.application.repository}/${plan.policy.environment}`, ...deploymentKeys(plan, id),
        ...deploymentIdentities(plan, id).map(value => 'identity:' + value)];
      return accountStub(env, id).inspectTargets(owner, scope, keys, plan.operation?.instanceId ?? null);
    }));
    return { resources: rows.some(row => row.conflict) ? 'conflict' : 'clear', lane: rows.every(row => row.available) ? 'free' : 'busy' };
  } catch (error) {
    return { resources: error?.message === 'resource-identity-conflict' ? 'conflict' : 'unconfirmed', lane: 'unconfirmed' };
  }
}

// The draft already validated the exact source preflight and any required build index.
// A successful GET proves neither dispatch/write access nor hosted runner capacity.
export async function deploymentHealth(env, vault, owner, plan, accounts) {
  const [connections, executor, { resources, lane }] = await Promise.all([
    vault.checkConnections(owner, plan.connections), executorStatus(env, plan.policy.github), targetStatus(env, vault, owner, plan, accounts),
  ]);
  const build = plan.application.executionPlan ? 'artifacts' : plan.application.preflight ? 'passed' : 'not-required';
  return { connections, writeAccess: 'untested', resources, lane, build, executor,
    blocked: connections.some(row => row.status !== 'readable') || executor !== 'ready' || resources !== 'clear' || lane === 'unconfirmed' };
}
