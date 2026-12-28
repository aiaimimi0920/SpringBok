import { connectedEnabled, executeReserved, reviewTargets, verifyConfirmation } from './connected-api.mjs';
import { connectedTaskId, accountStub } from './connected-store.mjs';
import { checkDeploymentLanes, LaneConflict } from './deployment-admission.mjs';
import { parallelScope } from './deployment-lanes.mjs';
import { deploymentHealth } from './deployment-health.mjs';
import { connectionsEnabled } from './connections-api.mjs';
import { openToken, sealToken } from './connections-crypto.mjs';
import { canonicalSba, exactSba, requireSba, sbaDigest, sbaEnabled } from './sba-control.mjs';

const exists = sql => sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deployment_queue'").toArray().length;
const find = (sql, id) => sql.exec('SELECT * FROM deployment_queue WHERE task=?', id).toArray()[0];
const binding = row => ({ id: row.task, provider: 'deployment-queue', target: JSON.stringify([row.digest, row.deadline]) });
const authority = (env, management) => sbaDigest([env.ADMIN_ORIGIN, ...(management
  ? [env.SBA_API_ORIGIN, env.SBA_MANAGEMENT_API] : [env.ACCESS_ISSUER, env.ACCESS_AUD, env.ADMIN_EMAILS])]);
const summary = row => ({ taskId: connectedTaskId(row.task), ...JSON.parse(row.summary),
  queuedAt: row.created, deadline: row.deadline, status: row.status === 'waiting' && row.deadline <= Date.now() ? 'expired' : row.status });

export async function queueRequest(env, vault, session, route, input) {
  requireSba(!session.apiKey && !session.automation);
  const owner = session.actor;
  if (route === 'queue-list') { exactSba(input, []); return { queue: await vault.queueRows(owner) }; }
  if (route === 'queue-cancel') { exactSba(input, ['taskId']); return vault.cancelQueue(owner, connectedTaskId(input.taskId)); }
  const { maxWaitSeconds, ...ticket } = input;
  requireSba(route === 'queue' && maxWaitSeconds === 900 && ticket.draft?.action === 'preview');
  await verifyConfirmation(env, session, ticket);
  const { taskId, draft, expiresAt } = ticket;
  const plan = await vault.deploymentDraft(owner, draft);
  requireSba(canonicalSba(plan) === canonicalSba(ticket.plan));
  const accounts = await reviewTargets(env, vault, owner, plan);
  const management = !!session.management;
  return vault.enqueue(owner, { taskId, draft, expiresAt, digest: plan.digest, accounts,
    scope: accounts.length === 1 ? parallelScope(plan) : null,
    summary: { repository: plan.application.repository, version: plan.application.manifest.version, environment: plan.policy.environment },
    deadline: Math.min(Date.now() + maxWaitSeconds * 1000, session.management?.expiresAt ?? Infinity),
    management, authority: await authority(env, management) });
}

export function queueRows(vault, owner) {
  vault.guard(owner);
  const sql = vault.ctx.storage.sql;
  if (!exists(sql)) return [];
  return sql.exec(`SELECT task,summary,created,deadline,status FROM deployment_queue
    WHERE status IN ('waiting','review','expired') ORDER BY rowid`).toArray().map(summary);
}

export async function enqueue(vault, owner, intent) {
  const storage = vault.ctx.storage, sql = storage.sql;
  vault.deploymentGuard(owner);
  const { taskId: task, digest, deadline, expiresAt, summary: details, ...payload } = intent;
  const data = JSON.stringify(payload);
  requireSba(new TextEncoder().encode(data).length <= 16000);
  const sealed = await sealToken(vault.env.CONNECTIONS_ENCRYPTION_KEY, owner, binding({ task, digest, deadline }), data);
  // Schedule before accepting. An extra empty alarm is safe; an accepted intent without a wakeup isn't.
  await storage.setAlarm(Date.now() + 1500);
  return storage.transactionSync(() => {
    const now = Date.now();
    requireSba(now < expiresAt && now < deadline && !vault.deploymentRecord(owner, task));
    sql.exec(`CREATE TABLE IF NOT EXISTS deployment_queue (task TEXT PRIMARY KEY, digest TEXT, created INTEGER,
      deadline INTEGER, summary TEXT, status TEXT, sealed TEXT)`);
    const prior = find(sql, task);
    if (prior) { requireSba(prior.digest === digest); return summary(prior); }
    sql.exec("DELETE FROM deployment_queue WHERE status!='waiting' AND deadline<?", now - 86400000);
    const counts = sql.exec("SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status='waiting') AS active FROM deployment_queue").one();
    requireSba(counts.active < 8 && counts.total < 256);
    sql.exec("INSERT INTO deployment_queue VALUES(?,?,?,?,?,'waiting',?)", task, digest, now, deadline, JSON.stringify(details), sealed);
    return summary(find(sql, task));
  });
}

export function cancelQueue(vault, owner, task) {
  vault.guard(owner);
  const sql = vault.ctx.storage.sql;
  return vault.ctx.storage.transactionSync(() => {
    const row = find(sql, task);
    requireSba(row && row.status !== 'recorded');
    sql.exec("UPDATE deployment_queue SET status='cancelled',sealed=NULL WHERE task=?", task);
    return summary(find(sql, task));
  });
}

// Runs inside the reservation transaction. Cancellation and an immediate submit cannot slip past it.
export function consumeQueue(sql, task, digest, queued) {
  const row = exists(sql) && find(sql, task);
  if (!queued) { requireSba(!row); return; }
  requireSba(row?.status === 'waiting' && row.digest === digest && row.deadline > Date.now());
  sql.exec("UPDATE deployment_queue SET status='recorded',sealed=NULL WHERE task=?", task);
}

export async function runQueue(vault) {
  const { env, ctx: { storage } } = vault, sql = storage.sql;
  if (!exists(sql)) return;
  sql.exec("UPDATE deployment_queue SET status='expired',sealed=NULL WHERE status='waiting' AND deadline<=?", Date.now());
  const rows = sql.exec("SELECT * FROM deployment_queue WHERE status='waiting' ORDER BY rowid LIMIT 8").toArray();
  if (!rows.length) return;
  const owner = sql.exec('SELECT owner FROM connection_owner WHERE id=1').one().owner;
  vault.guard(owner);
  await storage.setAlarm(Date.now() + 10000);
  const blocked = new Set();
  for (const row of rows) {
    let plan, reservation;
    try {
      requireSba(env.ENABLE_ADMIN === 'yes' && connectedEnabled(env) && connectionsEnabled(env) && sbaEnabled(env));
      const data = JSON.parse(await openToken(env.CONNECTIONS_ENCRYPTION_KEY, owner, binding(row), row.sealed));
      requireSba(data.draft.action === 'preview' && data.authority === await authority(env, data.management));
      // Do not refetch sources or inspect remote resources on each busy tick. Preserve order on overlapping accounts.
      const skip = data.accounts.some(id => blocked.has(id));
      data.accounts.forEach(id => blocked.add(id));
      if (skip) continue;
      const lanes = await Promise.all(data.accounts.map(id => accountStub(env, id).inspectLane(owner, data.scope)));
      if (lanes.some(lane => !lane.available)) continue;
      plan = await vault.deploymentDraft(owner, data.draft);
      requireSba(plan.digest === row.digest);
      const accounts = await reviewTargets(env, vault, owner, plan);
      requireSba(canonicalSba(accounts) === canonicalSba(data.accounts));
      requireSba(!(await deploymentHealth(env, vault, owner, plan, accounts)).blocked);
      await checkDeploymentLanes(env, owner, row.task, plan, accounts);
      reservation = await vault.reserveDeployment(owner, row.task, plan, true);
    } catch (error) {
      if (!(error instanceof LaneConflict)) sql.exec(`UPDATE deployment_queue SET sealed=NULL,
        status=CASE WHEN deadline<=? THEN 'expired' ELSE 'review' END WHERE task=? AND status='waiting'`, Date.now(), row.task);
      continue;
    }
    // All failures from this point belong to the original registered task, never to a retryable queue entry.
    if (!reservation.alreadyReserved) await executeReserved(env, owner, row.task, plan, reservation, null, vault);
    return;
  }
}
