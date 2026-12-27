import { requirePlan, requireSba } from './sba-control.mjs';

// Not a valid task ID. Old controllers must see a busy account, not an empty
// legacy lane, for as long as any parallel task is active.
const SHARED = 'scoped-deployments/v1';
export const laneCapacity = 4;

export function parallelScope(plan) {
  const d = plan.application.declaration;
  return d.schemaVersion === 2 && d.accountMode === 'single' && d.target === 'cloudflare-workers' &&
    d.targets.every(t => t.kind === 'worker' || t.kind === 'domain')
    ? `${plan.application.repository}/${plan.policy.environment}` : null;
}

function lane(sql) {
  return sql.exec('SELECT task FROM deployment_lane WHERE id=1').one().task;
}

export function activeTask(sql, task) {
  const current = lane(sql);
  return current === SHARED ? sql.exec('SELECT 1 FROM deployment_active WHERE task=?', task).toArray().length === 1 : current === task;
}

// Same predicate for a read-only admission check and the authoritative claim transaction.
// A busy lane need not have a visible deployment (different owner or deletion operation).
export function laneStatus(sql, owner, scope) {
  const current = lane(sql);
  if (current === null) return { available: true };
  if (current !== SHARED) {
    const row = sql.exec('SELECT identity FROM deployment_claims WHERE task=?', current).toArray()[0];
    const claim = row && JSON.parse(row.identity);
    const visible = claim?.owner === owner && claim.taskId === current && !claim.superseded;
    return { available: false, blockingTaskIds: visible ? [current] : [] };
  }
  const rows = sql.exec('SELECT task,owner,scope FROM deployment_active ORDER BY task').toArray();
  requireSba(rows.length > 0 && rows.length <= laneCapacity);
  const conflicts = rows.filter(r => scope === null || rows.length === laneCapacity || r.owner !== owner || r.scope === scope);
  return conflicts.length ? { available: false, blockingTaskIds: conflicts.filter(r => r.owner === owner).map(r => r.task) }
    : { available: true };
}

export function availableLane(sql, owner, scope) {
  requirePlan(laneStatus(sql, owner, scope).available, 'account-lane-busy');
}

// Called only inside the same transaction as the permanent resource claims.
export function takeLane(sql, owner, task, scope, parent) {
  if (parent) {
    requirePlan(activeTask(sql, parent), 'account-lane-busy');
    if (lane(sql) === SHARED) {
      const previous = sql.exec('SELECT owner,scope FROM deployment_active WHERE task=?', parent).one();
      requireSba(previous.owner === owner && previous.scope === scope);
      sql.exec('UPDATE deployment_active SET task=? WHERE task=?', task, parent);
    } else sql.exec('UPDATE deployment_lane SET task=? WHERE id=1', task);
    return;
  }
  availableLane(sql, owner, scope);
  if (scope !== null) {
    sql.exec('CREATE TABLE IF NOT EXISTS deployment_active (task TEXT PRIMARY KEY,owner TEXT NOT NULL,scope TEXT NOT NULL UNIQUE)');
    sql.exec('INSERT INTO deployment_active VALUES(?,?,?)', task, owner, scope);
  }
  sql.exec('UPDATE deployment_lane SET task=? WHERE id=1', scope === null ? task : SHARED);
}

export function releaseLane(sql, task) {
  if (lane(sql) === SHARED) {
    sql.exec('DELETE FROM deployment_active WHERE task=?', task);
    if (sql.exec('SELECT 1 FROM deployment_active LIMIT 1').toArray().length) return;
    sql.exec('UPDATE deployment_lane SET task=NULL WHERE id=1');
  } else sql.exec('UPDATE deployment_lane SET task=NULL WHERE id=1 AND task=?', task);
}
