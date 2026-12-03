import { requirePlan, requireSba } from './sba-control.mjs';

// Not a valid task ID. Old controllers must see a busy account, not an empty
// legacy lane, for as long as any parallel task is active.
const SHARED = 'scoped-deployments/v1';
const capacity = 4;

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

export function availableLane(sql, owner, scope) {
  const current = lane(sql);
  if (current === null) return;
  requirePlan(scope !== null && current === SHARED, 'account-lane-busy');
  const rows = sql.exec('SELECT owner,scope FROM deployment_active').toArray();
  requireSba(rows.length > 0);
  requirePlan(rows.length < capacity && rows.every(r => r.owner === owner && r.scope !== scope), 'account-lane-busy');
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
