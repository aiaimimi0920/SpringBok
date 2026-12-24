import { exactSba, requireSba, sbaDigest } from './sba-control.mjs';

// Only an operator-bound private service can supply live observations. No URL, token,
// or conditional value is taken from the browser, the candidate or an application log.
export async function businessCall(env, action, input) {
  const nonce = crypto.randomUUID(), binding = await sbaDigest(input);
  const response = await env.SBA_ENGINE.fetch(`https://engine.invalid/${action}`, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce, binding, input })
  });
  requireSba(response.status === 200 && response.body && response.headers.get('content-type')?.split(';')[0] === 'application/json');
  const reader = response.body.getReader(), bytes = new Uint8Array(16384);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      requireSba(length + value.length <= bytes.length);
      bytes.set(value, length); length += value.length;
    }
  } finally { await reader.cancel(); }
  const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0,length)));
  exactSba(result, ['nonce','binding','output']);
  requireSba(result.nonce === nonce && result.binding === binding);
  return result.output;
}

export const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
// Derive the frontier on the platform, never accept a caller-selected offset.
export function frontier(job, events, observation, keys) {
  exactSba(observation,['writer','lockDigest','versions','disposition','quiescent','rollbackSha']);
  const { versions, disposition, writer, lockDigest, quiescent, rollbackSha } = observation;
  requireSba((writer === null || writer === job.request.taskId) && isDigest(lockDigest) &&
    typeof quiescent === 'boolean' && ['unchanged','partial','committed','conflict'].includes(disposition) &&
    (rollbackSha === null || (typeof rollbackSha === 'string' && /^[a-f0-9]{40}$/.test(rollbackSha))));
  requireSba(keys.length && keys.length <= 48 && new Set(keys).size === keys.length && Array.isArray(versions) && versions.length === keys.length);
  versions.forEach((v,i) => { exactSba(v,['key','versionDigest']); requireSba(v.key === keys[i] && isDigest(v.versionDigest)); });
  const latest = new Map(), completed = [], modes = [];
  for (const row of events) {
    if (row.status === 'succeeded') completed.push(row.id);
    for (const item of row.resources) latest.set(item.key,item.versionDigest);
  }
  const last = events.at(-1), d = job.result?.diagnostics;
  const stage = last && last.status !== 'succeeded' ? last.id : d?.failedStep ?? 'finalize-recovery';
  const matches = versions.every(v => !latest.has(v.key) || latest.get(v.key) === v.versionDigest);
  if (quiescent && disposition !== 'conflict' && !completed.includes(stage)) {
    if (disposition === 'unchanged' && matches && job.status === 'failed' && d?.retryable && d.effects === 'NONE' &&
        d.failedStep === stage && events.every(e => e.effects === 'NONE')) modes.push('retry');
    if (job.status === 'failed' && matches && completed.length && last?.status === 'failed' && last.effects === 'NONE' &&
        disposition === 'unchanged' && d?.failedStep === last.id) modes.push('resume');
    if (events.length && ['partial','committed'].includes(disposition)) modes.push('recover');
    if (rollbackSha && job.request.action === 'update' && job.request.previous.sourceSha === rollbackSha) modes.push('rollback');
  }
  return { modes, stage, completed };
}

export async function transferWriter(env, request, runId) {
  const { context, taskId, repository, sourceSha } = request;
  const output = await businessCall(env, 'transfer', { context, taskId, repository, sourceSha, runId });
  exactSba(output,['writer','priorDigest','lockDigest']);
  requireSba(output.writer === taskId && output.priorDigest === context.lockDigest &&
    isDigest(output.lockDigest) && output.lockDigest !== context.lockDigest);
  return output;
}
