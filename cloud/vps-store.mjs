import { exact } from './protocol.mjs';
import { isUuid } from './catalog-contract.mjs';
import { canResolve, checkVps, offer, plan, receipt, same, selection, slot } from './vps-contract.mjs';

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
    const resolving = Object.hasOwn(row, 'resolution');
    exact(row, ['input', 'status', 'queuedAt', 'claimedAt', 'receipt', ...(resolving ? ['resolution'] : [])]);
    row.input = plan(row.input, scope);
    const id = row.input.request.requestId;
    checkVps(!ids.has(id) && !occupied(last) && time(row.queuedAt) && row.input.request.revision < state.revision);
    ids.add(id); last = row;
    if (row.receipt !== null) {
      row.receipt = receipt(row.receipt, row.input);
      checkVps((row.status === row.receipt.outcome || (resolving && row.status === 'aborted')) && time(row.claimedAt));
    } else if (['claimed', 'unknown'].includes(row.status)) checkVps(time(row.claimedAt));
    else checkVps(['queued', 'expired', 'cancelled'].includes(row.status) && row.claimedAt === null);
    if (resolving) {
      exact(row.resolution, ['revision', 'expiresAt', 'resolvedAt']);
      const { revision, expiresAt, resolvedAt } = row.resolution;
      checkVps(canResolve(row.receipt) && time(revision) && revision <= state.revision && time(expiresAt));
      checkVps(row.status === 'aborted' ? time(resolvedAt) && resolvedAt < expiresAt : resolvedAt === null);
    }
  }
  return state;
}

// Runs entirely inside NodeMailbox's joined/credential transaction. A claimed delivery is never reissued.
export function vpsTransaction(sql, scope, operation, value, now = Date.now()) {
  sql.exec('CREATE TABLE IF NOT EXISTS vps_deployments (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)');
  const stored = sql.exec('SELECT state FROM vps_deployments WHERE id=1').toArray()[0];
  const state = stored ? readState(stored.state, scope) : { enrollmentId: scope.enrollmentId, revision: 0, targets: [], jobs: [] };
  // A separate primary-key lookup preserves exact duplicate detection and lost acknowledgments
  // without scanning or returning old plans in every poll. Archiving shares the mailbox transaction.
  sql.exec('CREATE TABLE IF NOT EXISTS vps_history (request TEXT PRIMARY KEY, record TEXT NOT NULL)');
  function find(id) {
    checkVps(isUuid(id));
    const live = state.jobs.find(j => j.input.request.requestId === id);
    if (live) return live;
    const record = sql.exec('SELECT record FROM vps_history WHERE request=?', id).toArray()[0]?.record;
    if (record === undefined) return;
    const [job] = readState(JSON.stringify({ ...state, jobs: [JSON.parse(record)] }), scope).jobs;
    checkVps(!occupied(job) && job.input.request.requestId === id);
    return job;
  }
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
    const job = find(value.requestId);
    checkVps(job && job.claimedAt !== null);
    const proof = receipt(value, job.input);
    if (job.receipt) checkVps(same(proof, job.receipt));
    else if (job.status === 'claimed') { job.receipt = proof; job.status = proof.outcome; state.revision++; }
    else if (job.status === 'unknown' && canResolve(proof)) { job.receipt = proof; state.revision++; }
    return finish({ requestId: proof.requestId, status: job.status === 'aborted' ? 'unknown' : job.status });
  }
  if (operation === 'authorize-abort') {
    exact(value, ['requestId', 'revision']);
    checkVps(last?.status === 'unknown' && canResolve(last.receipt) && value.requestId === last.input.request.requestId && value.revision === state.revision);
    checkVps(!last.resolution || last.resolution.expiresAt <= now);
    last.resolution = { revision: ++state.revision, expiresAt: now + 120_000, resolvedAt: null };
    return finish({ status: 'unknown', expiresAt: last.resolution.expiresAt });
  }
  if (operation === 'resolution') {
    exact(value, ['requestId', 'planDigest', 'revision']);
    const job = find(value.requestId);
    checkVps(job && job.input.planDigest === value.planDigest && canResolve(job.receipt));
    const identity = { requestId: value.requestId, planDigest: value.planDigest };
    if (job.status === 'aborted') return finish({ ...identity, status: 'aborted' });
    checkVps(job === last && job.status === 'unknown');
    const grant = job.resolution;
    if (!grant || grant.expiresAt <= now) return finish({ ...identity, status: 'unknown' });
    if (value.revision === null) return finish({ ...identity, status: 'inspect', revision: grant.revision });
    checkVps(value.revision === grant.revision);
    grant.resolvedAt = now; job.status = 'aborted'; state.revision++;
    return finish({ ...identity, status: 'aborted' });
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
  const duplicate = find(request.requestId);
  if (duplicate) {
    checkVps(input && same(duplicate.input, input)); return finish({ status: duplicate.status });
  }
  checkVps(request.revision === state.revision && !occupied(last));
  checkVps(state.targets.some(t => same(t.target, request.target) && now < t.seenAt + ttl));
  if (!input) return finish(request);
  if (state.jobs.length === 100) {
    for (const job of state.jobs.splice(0, 50)) {
      checkVps(!occupied(job));
      sql.exec('INSERT INTO vps_history VALUES(?,?)', job.input.request.requestId, JSON.stringify(job));
    }
  }
  state.jobs.push({ input, status: 'queued', queuedAt: now, claimedAt: null, receipt: null }); state.revision++;
  return finish({ status: 'queued' });
}
