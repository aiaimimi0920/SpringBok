import { accountStub, connectedStub, connectedTaskId } from './connected-store.mjs';
import { parallelScope } from './deployment-lanes.mjs';
import { pendingUpdate } from './preparation-recovery.mjs';
import { canonicalSba, exactSba, requirePlan, requireSba } from './sba-control.mjs';
import { resolveInstanceConnections } from './service-preview.mjs';
import { assertNotRetired } from './service-retirement.mjs';

export const supersedableUpdate = record => pendingUpdate(record) && !record.domainMigration && !!record.service.accounts;

function current(vault, owner, instanceId, taskId) {
  requireSba(vault.activeServiceHead(owner, taskId) === instanceId);
  assertNotRetired(vault, owner, instanceId);
  const record = vault.deploymentRecord(owner, taskId);
  requireSba(supersedableUpdate(record));
  return record;
}

// Only the new commit is selectable. The skipped task is evidence, not a source
// of configuration, credentials, preflight results or executor pins.
export async function supersessionInput(vault, owner, raw) {
  exactSba(raw, ['action', 'instanceId', 'previousTaskId', 'sourceSha']);
  const { instanceId, previousTaskId: taskId, sourceSha } = raw;
  connectedTaskId(instanceId); connectedTaskId(taskId);
  requireSba(typeof sourceSha === 'string' && /^[a-f0-9]{40}$/.test(sourceSha));
  const record = current(vault, owner, instanceId, taskId);
  requireSba(await connectedStub(vault.env, taskId).uninitialized());
  const { parentTaskId, application } = record.service;
  const { plan } = await connectedStub(vault.env, parentTaskId).bootstrap(owner);
  const declaration = plan.application.declaration;
  requireSba(declaration.schemaVersion === 2 && plan.accounts.runtime.accountId === record.accountId &&
    Object.values(plan.accounts).every(row => row.accountId === record.accountId) &&
    (!record.applicationSecrets || canonicalSba(record.applicationSecrets) === canonicalSba(plan.applicationSecrets)) &&
    plan.application.repository === application.repository && plan.application.manifest.id === application.id &&
    plan.policy.environment === record.service.environment && !plan.previewOf && !plan.verificationOf);
  const connections = resolveInstanceConnections(vault, plan);
  const accounts = Object.fromEntries(declaration.accounts.slice(1).map(a => [a.key, connections['cloudflare_' + a.key]]));
  return { supersedes: { taskId, digest: record.digest, application }, input: {
    action: 'preview', github: connections.github, cloudflare: connections.cloudflare, accounts,
    repository: plan.application.repository, environment: plan.policy.environment, sourceSha,
    instance: { id: instanceId, previousTaskId: parentTaskId }, values: {}, resources: {},
  } };
}

function validate(vault, owner, plan) {
  const { instanceId, previousTaskId, action } = plan.operation;
  const record = current(vault, owner, instanceId, plan.supersedes.taskId);
  requireSba(action === 'update' && !plan.operation.domainMigration && previousTaskId === record.service.parentTaskId &&
    record.digest === plan.supersedes.digest && canonicalSba(plan.supersedes.application) === canonicalSba(record.service.application) &&
    plan.accounts.runtime.accountId === record.accountId && Object.values(plan.accounts).every(a => a.accountId === record.accountId));
  return record;
}

export async function checkSupersession(vault, owner, plan, seal) {
  const record = vault.ctx.storage.transactionSync(() => {
    const row = validate(vault, owner, plan);
    if (seal) {
      const sql = vault.ctx.storage.sql;
      requirePlan(sql.exec('SELECT COUNT(*) AS n FROM connection_deployments').one().n < 4096, 'capacity-limit-reached');
      // Serialize against resume-submit before leaving the vault. An interrupted
      // handoff can be replanned, but must never reopen the old execution path.
      row.superseding = true;
      sql.exec('UPDATE connection_deployments SET record=? WHERE task=?', JSON.stringify(row), row.taskId);
    }
    return row;
  });
  const locks = accountStub(vault.env, record.accountId);
  const result = await locks.checkSupersession(owner, record.service.id, record.service.parentTaskId,
    record.taskId, record.digest, parallelScope(plan), seal);
  requireSba(!seal || result.sealed);
}

// Called in the same transaction as inserting the new reservation.
export function finishSupersession(vault, owner, plan, replacement) {
  const record = validate(vault, owner, plan);
  requireSba(record.superseding && replacement.taskId !== record.taskId);
  delete record.superseding;
  record.supersededBy = replacement.taskId;
  record.supersededAt = replacement.createdAt;
  replacement.supersedes = plan.supersedes;
  vault.ctx.storage.sql.exec('UPDATE connection_deployments SET record=? WHERE task=?', JSON.stringify(record), record.taskId);
}
