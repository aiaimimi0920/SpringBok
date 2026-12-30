import { ownerId, validVaultKey } from './connections-contract.mjs';
import { deploymentScope } from './deployment-suite.mjs';
import { requireSba as need } from './sba-control.mjs';
import { validateSnapshot, snapshotAccounts, maxSnapshotBytes } from '../src/control-snapshot.mjs';

export const recoveryEnabled = env => env.ENABLE_RECOVERY_SNAPSHOT === 'yes' && env.ENABLE_CONNECTIONS === 'yes' &&
  env.ENABLE_CONNECTED_DEPLOYMENTS === 'yes' && env.ENABLE_SBA === 'yes' && validVaultKey(env.CONNECTIONS_ENCRYPTION_KEY);

// Deliberately not guard(): a read must never initialise a missing vault.
export function checkVaultTarget({ env, ctx }, owner) {
  need(ctx.id.toString() === env.CONNECTIONS.idFromName(`connections/v1/${ownerId(owner)}`).toString());
  need(ctx.storage.sql.exec('SELECT owner FROM connection_owner WHERE id=1').one().owner === owner);
  return true;
}

// Optional tables are created lazily. Missing parts of an existing group indicate corruption.
function tables(sql, ...names) {
  const found = names.filter(name => sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length);
  need(!found.length || found.length === names.length);
  return found.length !== 0;
}

export function vaultIndex(vault, owner) {
  need(recoveryEnabled(vault.env));
  checkVaultTarget(vault, owner);
  const { sql } = vault.ctx.storage;
  const connections = sql.exec(`SELECT id, json_extract(metadata,'$.provider') provider,
    json_extract(metadata,'$.target') target, json_extract(metadata,'$.revision') revision,
    json_extract(metadata,'$.state') state FROM connections ORDER BY id`).toArray();
  const resources = tables(sql, 'resource_meta', 'resources', 'resource_lists') ? sql.exec(
    'SELECT id, connection, kind, remote_id remoteId FROM resources ORDER BY id LIMIT 8193').toArray() : [];
  const imports = tables(sql, 'service_import_meta', 'service_imports') ? sql.exec('SELECT id FROM service_imports ORDER BY id').toArray() : [];
  const deployments = tables(sql, 'connection_deployment_meta', 'connection_deployments') ? sql.exec(`SELECT task,
    coalesce(json_extract(record,'$.service.id'),task) instance, json_extract(record,'$.digest') digest,
    json_extract(record,'$.createdAt') createdAt, json_extract(record,'$.accountId') account,
    json_extract(record,'$.accountIds') accounts FROM connection_deployments ORDER BY rowid LIMIT 8193`).toArray()
    .map(({ accounts, ...row }) => ({ ...row, accounts: accounts === null ? [row.account] : JSON.parse(accounts) })) : [];
  return { connections, resources, imports, deployments };
}

export function lockIndex({ env, ctx }, owner, account) {
  need(recoveryEnabled(env) && deploymentScope(account));
  need(ctx.id.toString() === env.DEPLOYMENT_LOCKS.idFromName(`deployment-account/v1/${account}`).toString());
  ownerId(owner);
  const { sql } = ctx.storage;
  const deployed = tables(sql, 'deployment_claims', 'deployment_keys', 'deployment_lane');
  const imported = tables(sql, 'import_claims', 'import_keys');
  need(deployed || !(imported || tables(sql, 'deletion_claims') || tables(sql, 'deployment_active')));
  const claims = deployed ? sql.exec(`SELECT task,
    coalesce(json_extract(identity,'$.instanceId'),json_extract(identity,'$.superseded.instanceId'),task) instance,
    coalesce(json_extract(identity,'$.digest'),json_extract(identity,'$.superseded.digest')) digest,
    json_type(identity,'$.superseded') IS NOT NULL superseded
    FROM deployment_claims WHERE json_extract(identity,'$.owner')=? ORDER BY rowid`, owner).toArray() : [];
  const imports = imported ? sql.exec("SELECT id FROM import_claims WHERE json_extract(identity,'$.owner')=? ORDER BY id", owner).toArray() : [];
  const deletions = tables(sql, 'deletion_claims') ? sql.exec(
    'SELECT operation, instance, digest, finished FROM deletion_claims WHERE owner=? ORDER BY rowid', owner).toArray() : [];
  // Imported reservations are mirrored in deployment_keys. Only join to this owner's claims.
  const owned = new Set([...claims.map(row => row.task), ...imports.map(row => row.id)]);
  const reservations = [];
  if (deployed) for (const row of sql.exec('SELECT task, key FROM deployment_keys WHERE task IN (SELECT value FROM json_each(?)) ORDER BY key LIMIT 8193', JSON.stringify([...owned]))) {
    reservations.push(row);
    need(reservations.length <= 8192);
  }
  const active = tables(sql, 'deployment_active') ? sql.exec('SELECT task FROM deployment_active WHERE owner=? ORDER BY task', owner).toArray() : [];
  if (deployed) {
    const { task } = sql.exec('SELECT task FROM deployment_lane WHERE id=1').one();
    if (owned.has(task) || deletions.some(row => row.operation === task)) active.push({ task });
  }
  return { account, claims, imports, deletions, reservations, active };
}

export async function recoverySnapshot(env, owner) {
  const startedAt = Date.now();
  const vault = await env.CONNECTIONS.get(env.CONNECTIONS.idFromName(`connections/v1/${ownerId(owner)}`)).recoveryIndex(owner);
  const locks = [];
  let size = JSON.stringify(vault).length;
  for (const account of snapshotAccounts(vault)) {
    need(deploymentScope(account));
    const index = await env.DEPLOYMENT_LOCKS.get(env.DEPLOYMENT_LOCKS.idFromName(`deployment-account/v1/${account}`)).recoveryIndex(owner, account);
    size += JSON.stringify(index).length;
    need(size <= maxSnapshotBytes);
    locks.push(index);
  }
  return validateSnapshot({ schemaVersion: 1, owner, startedAt, completedAt: Date.now(), vault, locks }, owner);
}
