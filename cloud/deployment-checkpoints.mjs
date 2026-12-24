import { validateCheckpoint, maxCheckpoints } from '../src/sba/checkpoint.mjs';
import { canonicalSba, exactSba, requireSba, sbaDigest } from './sba-control.mjs';
import { deploymentTargets } from './deployment-contract.mjs';

export const checkpointEligible = request => request.schemaVersion === 3 && request.action !== 'verify';

async function bindingFor({ taskId, plan }, job) {
  const { request, runId, requestDigest } = job;
  requireSba(request.taskId === taskId && checkpointEligible(request) && job.permitId && runId);
  return { taskId, instanceId: plan.operation?.instanceId ?? taskId, action: request.action,
    sourceSha: request.sourceSha, requestDigest, runId, runAttempt: 1, executorSha: plan.policy.github.executorSha,
    planDigest: plan.digest, inventoryDigest: await sbaDigest({ resources: plan.resources, configuration: plan.configuration,
      connections: plan.connections, operation: plan.operation ?? null }) };
}

function validateEvents(events, plan, job) {
  requireSba(Array.isArray(events) && events.length > 0 && events.length <= maxCheckpoints);
  const allowed = new Set([...Object.keys(plan.resources).map(key => 'resource-' + key),
    ...deploymentTargets(plan.application.declaration, plan.configuration).map((_, index) => 'target-' + index)]);
  const prior = [];
  for (const row of events) {
    exactSba(row, ['event', 'recordedAt']);
    requireSba(Number.isSafeInteger(row.recordedAt) && row.recordedAt >= job.permitAt && row.recordedAt < job.resultDeadline);
    validateCheckpoint(row.event, prior);
    requireSba(row.event.resources.every(item => allowed.has(item.key)));
    prior.push(row.event);
  }
}

// The digest includes the private permit, never returned by state or stored again here.
const seal = (journal, job) => sbaDigest({ journal, permitId: job.permitId });
export async function readCheckpoints(sql, record, job) {
  if (!job?.permitId || !sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='connected_checkpoints'").toArray().length) return null;
  const row = sql.exec('SELECT * FROM connected_checkpoints').one();
  const journal = JSON.parse(row.record);
  exactSba(journal, ['binding', 'events']);
  requireSba(row.id === 1 && await seal(journal, job) === row.digest &&
    canonicalSba(journal.binding) === canonicalSba(await bindingFor(record, job)));
  validateEvents(journal.events, record.plan, job);
  return journal;
}

// Called under the task's concurrency gate. Recheck the exact live job after entering it:
// receipt settlement or expiry may have won the race after inspect().
export async function appendCheckpoint(ctx, record, job, runId, input) {
  requireSba(job?.status === 'running' && job.runId === runId && job.requestDigest === input.requestDigest &&
    job.permitId === input.permitId && record.taskId === input.taskId && Date.now() < job.resultDeadline);
  const sql = ctx.storage.sql;
  requireSba(canonicalSba(JSON.parse(sql.exec('SELECT state FROM sba_deployment WHERE id=1').one().state)) === canonicalSba(job));
  const journal = await readCheckpoints(sql, record, job) ?? { binding: await bindingFor(record, job), events: [] };
  const { event } = input, sequence = event?.sequence;
  requireSba(Number.isSafeInteger(sequence) && sequence > 0);
  if (sequence <= journal.events.length) {
    requireSba(canonicalSba(journal.events[sequence - 1].event) === canonicalSba(event));
    return { sequence };
  }
  journal.events.push({ event, recordedAt: Date.now() });
  validateEvents(journal.events, record.plan, job);
  const digest = await seal(journal, job);
  ctx.storage.transactionSync(() => {
    requireSba(Date.now() < job.resultDeadline);
    sql.exec('CREATE TABLE IF NOT EXISTS connected_checkpoints (id INTEGER PRIMARY KEY CHECK(id=1), record TEXT NOT NULL, digest TEXT NOT NULL)');
    sql.exec('INSERT OR REPLACE INTO connected_checkpoints VALUES(1,?,?)', JSON.stringify(journal), digest);
  });
  return { sequence };
}
