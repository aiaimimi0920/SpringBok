import { exact } from './protocol.mjs';
import { checkVps, offer, plan, receipt, same, selection, slot } from './vps-contract.mjs';

const occupied = row => ['queued', 'claimed', 'unknown'].includes(row?.status);
const time = t => Number.isSafeInteger(t) && t > 0;
const ttl = 300_000, claimTimeout = 900_000;

function readState(raw, scope) {
  const state = JSON.parse(raw);
  exact(state, ['enrollmentId', 'revision', 'targets', 'jobs']);
  checkVps(state.enrollmentId === scope.enrollmentId && Number.isSafeInteger(state.revision) && state.revision >= 0);
  checkVps(Array.isArray(state.targets) && state.targets.length <= 8 && Array.isArray(state.jobs) && state.jobs.length <= 100);
  const slots = new Set(), ids = new Set();
  for (const row of state.targets) {
    exact(row, ['target', 'seenAt']); row.target = offer(row.target);
    checkVps(time(row.seenAt) && !slots.has(slot(row.target))); slots.add(slot(row.target));
  }
  let last = null;
  for (const row of state.jobs) {
    exact(row, ['input', 'status', 'queuedAt', 'claimedAt', 'receipt']);
    row.input = plan(row.input, scope);
    const id = row.input.request.requestId;
    checkVps(!ids.has(id) && !occupied(last) && time(row.queuedAt) && row.input.request.revision < state.revision);
    ids.add(id); last = row;
    if (row.receipt !== null) {
      row.receipt = receipt(row.receipt, row.input);
      checkVps(row.status === row.receipt.outcome && time(row.claimedAt));
    } else if (['claimed', 'unknown'].includes(row.status)) checkVps(time(row.claimedAt));
    else checkVps(['queued', 'expired', 'cancelled'].includes(row.status) && row.claimedAt === null);
  }
  return state;
}

// Runs entirely inside NodeMailbox's joined/credential transaction. A claimed delivery is never reissued.
export function vpsTransaction(sql, scope, operation, value, now = Date.now()) {
  sql.exec('CREATE TABLE IF NOT EXISTS vps_deployments (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)');
  const stored = sql.exec('SELECT state FROM vps_deployments WHERE id=1').toArray()[0];
  const state = stored ? readState(stored.state, scope) : { enrollmentId: scope.enrollmentId, revision: 0, targets: [], jobs: [] };
  const last = state.jobs.at(-1);
  if (last?.status === 'queued' && now >= last.queuedAt + ttl) { last.status = 'expired'; state.revision++; }
  if (last?.status === 'claimed' && now >= last.claimedAt + claimTimeout) { last.status = 'unknown'; state.revision++; }
  const finish = result => {
    const raw = JSON.stringify(state);
    if (raw !== stored?.state) sql.exec('INSERT OR REPLACE INTO vps_deployments VALUES(1,?)', raw);
    return { ...scope, result };
  };
  if (operation === 'snapshot') return finish({ ...state, targets: state.targets.filter(t => now < t.seenAt + ttl) });
  if (operation === 'poll') {
    exact(value, ['protocolVersion', 'target']); checkVps(value.protocolVersion === 2);
    const target = offer(value.target), row = state.targets.find(t => slot(t.target) === slot(target));
    if (!row || !same(row.target, target)) {
      state.targets = state.targets.filter(t => t !== row && now < t.seenAt + ttl);
      checkVps(state.targets.length < 8); state.targets.push({ target, seenAt: now }); state.revision++;
    } else if (now >= row.seenAt + 60_000) row.seenAt = now;
    if (!occupied(last)) return finish({ status: 'idle' });
    if (last.status !== 'queued') return finish({ status: last.status });
    if (!same(last.input.request.target, target)) return finish({ status: 'idle' });
    last.status = 'claimed'; last.claimedAt = now; state.revision++;
    return finish({ status: 'delivery', input: last.input, expiresAt: now + claimTimeout });
  }
  if (operation === 'report') {
    const job = state.jobs.find(j => j.input.request.requestId === value.requestId);
    checkVps(job && job.claimedAt !== null);
    const proof = receipt(value, job.input);
    if (job.receipt) checkVps(same(proof, job.receipt));
    else if (job.status === 'claimed') { job.receipt = proof; job.status = proof.outcome; state.revision++; }
    return finish({ requestId: proof.requestId, status: job.status });
  }
  if (operation === 'cancel') {
    exact(value, ['requestId', 'revision']);
    checkVps(last?.status === 'queued' && value.requestId === last.input.request.requestId && value.revision === state.revision);
    last.status = 'cancelled'; state.revision++;
    return finish({ status: last.status });
  }
  checkVps(['preview', 'submit'].includes(operation));
  const input = operation === 'submit' ? plan(value, scope) : null;
  const request = input ? input.request : selection(value);
  const duplicate = state.jobs.find(j => j.input.request.requestId === request.requestId);
  if (duplicate) {
    checkVps(input && same(duplicate.input, input)); return finish({ status: duplicate.status });
  }
  checkVps(request.revision === state.revision && !occupied(last) && state.jobs.length < 100);
  checkVps(state.targets.some(t => same(t.target, request.target) && now < t.seenAt + ttl));
  if (!input) return finish(request);
  state.jobs.push({ input, status: 'queued', queuedAt: now, claimedAt: null, receipt: null }); state.revision++;
  return finish({ status: 'queued' });
}
