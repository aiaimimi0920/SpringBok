import { accountStub, connectedStub, connectedTaskId } from './connected-store.mjs';
import { sbaDigest, canonicalSba, requireSba, requirePlan } from './sba-control.mjs';
import { compareVersions } from '../src/sba/contract.mjs';
import { deploymentTargets } from './deployment-contract.mjs';
import { migrationEdges } from './domain-migration.mjs';

export const serviceId = entry => entry.service?.id ?? entry.taskId;
export const serviceEntries = (index, id) => index.filter(entry => serviceId(entry) === id);
const identities = resources => Object.fromEntries(Object.entries(resources).map(([key, r]) => [key, { kind: r.kind, accountId: r.accountId, remoteId: r.remoteId, name: r.name }]));

export function serviceSummary(taskId, plan) {
  return { id: plan.operation?.instanceId ?? taskId, parentTaskId: plan.operation?.previousTaskId ?? null,
    action: plan.operation?.action ?? 'deploy', previous: plan.operation?.previous ?? null,
    application: { id: plan.application.manifest.id, name: plan.application.manifest.name, version: plan.application.manifest.version,
      repository: plan.application.repository, sourceSha: plan.application.sourceSha },
    environment: plan.policy.environment, accountId: plan.application.declaration.accountPath.reduce((value,key)=>value[key],plan.configuration), connections: plan.connections, resources: plan.resources,
    targets: deploymentTargets(plan.application.declaration, plan.configuration), ...(plan.accounts?{accounts:plan.accounts}:{}), ...(plan.previewOf?{previewOf:plan.previewOf}:{}) };
}

export async function updateOperation(vault, owner, instance, plan, selectedDomains = null) {
  connectedTaskId(instance.id); connectedTaskId(instance.previousTaskId);
  const index = await vault.deploymentIndex(owner), entries = serviceEntries(index, instance.id);
  if (plan.supersedes) {
    const pending = entries[0];
    requireSba(!selectedDomains && pending?.taskId === plan.supersedes.taskId && pending.digest === plan.supersedes.digest &&
      entries.filter(row => !row.supersededBy)[1]?.taskId === instance.previousTaskId);
    requirePlan(plan.policy.sourceSha !== pending.service.application.sourceSha &&
      compareVersions(plan.application.manifest.version, pending.service.application.version) > 0, 'version-not-newer');
  } else requireSba(entries.length && entries[0].taskId === instance.previousTaskId);
  const stub = connectedStub(vault.env, instance.previousTaskId), bootstrap = await stub.bootstrap(owner), job = await stub.inspect(owner);
  requireSba(job && ['succeeded', 'deployed-unverified'].includes(job.status) && job.result?.status === job.status);
  if (plan.supersedes) requireSba(job.status === 'succeeded');
  const old = bootstrap.plan;
  requireSba(!old.previewOf && (old.operation?.instanceId ?? instance.previousTaskId) === instance.id);
  requirePlan(plan.application.repository.toLowerCase() === old.application.repository.toLowerCase() &&
    plan.application.manifest.id === old.application.manifest.id && plan.policy.environment === old.policy.environment &&
    canonicalSba(plan.application.manifest.runtime) === canonicalSba(old.application.manifest.runtime) &&
    plan.connections.cloudflare.id === old.connections.cloudflare.id &&
    canonicalSba(identities(plan.resources)) === canonicalSba(identities(old.resources)), 'declaration-incompatible');
  const edges = selectedDomains ? migrationEdges(old, plan, selectedDomains) : null;
  if (!edges) requirePlan(canonicalSba(plan.configuration) === canonicalSba(old.configuration) &&
    canonicalSba(deploymentTargets(plan.application.declaration, plan.configuration)) === canonicalSba(deploymentTargets(old.application.declaration, old.configuration)), 'declaration-incompatible');
  requirePlan(plan.policy.sourceSha !== job.request.sourceSha && compareVersions(plan.application.manifest.version, job.request.applicationVersion) > 0, 'version-not-newer');
  if (edges) await accountStub(vault.env,plan.accounts.runtime.accountId).checkDomainAvailability(owner,instance,edges.map(edge=>edge.to));
  const operation = { action: 'update', instanceId: instance.id, previousTaskId: instance.previousTaskId,
    previous: { sourceSha: job.request.sourceSha, applicationVersion: job.request.applicationVersion },
    previousResultDigest: await sbaDigest(job.result), ...(edges ? {domainMigration: edges} : {}) };
  return operation;
}
