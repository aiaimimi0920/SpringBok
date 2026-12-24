import { canonicalSba, requireSba, sbaDigest } from './sba-control.mjs';
import { checkpointEligible } from './deployment-checkpoints.mjs';

export function recordHeartbeat(sql,job,runId,input) {
  requireSba(job?.status === 'running' && checkpointEligible(job.request) && job.runId === runId &&
    job.request.taskId === input.taskId && job.requestDigest === input.requestDigest && job.permitId === input.permitId &&
    Date.now() < job.resultDeadline && canonicalSba(JSON.parse(sql.exec('SELECT state FROM sba_deployment').one().state)) === canonicalSba(job));
  sql.exec('CREATE TABLE IF NOT EXISTS engine_heartbeat (id INTEGER PRIMARY KEY CHECK(id=1),at INTEGER NOT NULL)');
  sql.exec('INSERT OR REPLACE INTO engine_heartbeat VALUES(1,?)',Date.now());
  return { received:true };
}

export async function engineAudit(sql,permit,phase,proof) {
  const event = { phase, proof, at:Date.now(), requestDigest:permit.requestDigest };
  const digest = await sbaDigest({ event, permitId:permit.permitId });
  sql.exec('CREATE TABLE IF NOT EXISTS recovery_audit (phase TEXT PRIMARY KEY,event TEXT NOT NULL,digest TEXT NOT NULL)');
  sql.exec('INSERT INTO recovery_audit VALUES(?,?,?)',phase,JSON.stringify(event),digest);
}

export async function engineState(sql,job) {
  const tables = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('engine_heartbeat','recovery_audit','recovery_fence')").toArray().map(row=>row.name);
  const heartbeat = tables.includes('engine_heartbeat') ? sql.exec('SELECT at FROM engine_heartbeat').one().at : null;
  const history = [];
  if (tables.includes('recovery_audit')) for (const row of sql.exec('SELECT * FROM recovery_audit ORDER BY rowid').toArray()) {
    const event = JSON.parse(row.event);
    requireSba(row.phase === ['intent','transferred'][history.length] && event.phase === row.phase &&
      event.requestDigest === job.requestDigest && row.digest === await sbaDigest({event,permitId:job.permitId}));
    history.push(event);
  }
  const state = tables.includes('recovery_fence') ? 'RECONCILING' : job.status === 'running' ?
    (Date.now() - (heartbeat ?? job.permitAt) > 120000 ? 'STALE_SUSPECTED' : 'RUNNING') :
    ['failed','unknown'].includes(job.status) ? 'BLOCKED' : 'IDLE';
  return { state,heartbeat,history };
}
