import { requireSba } from './sba-control.mjs';

export function resourceCapacity(sql) {
  const registered = sql.exec('SELECT COUNT(*) AS n FROM resources').one().n;
  const tables = sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('connection_deployment_meta','connection_deployments')").one().n;
  if (!tables) return registered; // A resource can be registered before the first deployment.
  requireSba(tables === 2 && sql.exec('SELECT version FROM connection_deployment_meta').one().version === 1);

  // Ready resources are already registered. Other phases reserve their entire intent,
  // not just successful provider results. NULL denotes damage and must not be summed as zero.
  // Reject ambiguous reservation keys: json_extract and JSON.parse need not pick the same duplicate.
  const { damaged, reserved } = sql.exec(`
    WITH slots(n) AS MATERIALIZED (
      SELECT CASE
        WHEN NOT json_valid(record) THEN NULL
        WHEN json_type(record) <> 'object' THEN NULL
        WHEN json_type(record,'$.preparation') IS NULL THEN 0
        WHEN (SELECT count(*) FROM json_each(d.record) WHERE key='preparation') <> 1 THEN NULL
        WHEN json_type(record,'$.preparation') = 'null' THEN 0
        WHEN (SELECT count(*) FROM json_each(d.record,'$.preparation') WHERE key='phase') > 1 THEN NULL
        WHEN json_extract(record,'$.preparation.phase') = 'ready' THEN 0
        WHEN json_type(record,'$.preparation.intent.resources') = 'object'
          AND (SELECT count(*) FROM json_each(d.record,'$.preparation') WHERE key='intent') = 1
          AND (SELECT count(*) FROM json_each(d.record,'$.preparation.intent') WHERE key='resources') = 1
          THEN (SELECT CASE WHEN count(*)=count(DISTINCT key) THEN count(*) END
                FROM json_each(d.record,'$.preparation.intent.resources'))
      END FROM connection_deployments AS d
    )
    SELECT count(*) - count(n) AS damaged, coalesce(sum(n),0) AS reserved FROM slots`).one();
  requireSba(damaged === 0);
  return registered + reserved;
}
