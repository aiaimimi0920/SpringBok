import { mkdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { exact } from '../../cloud/protocol.mjs';
import { nodeCredential } from '../../cloud/credential-contract.mjs';
import { canResolve, checkVps, plan, receipt, same } from '../../cloud/vps-contract.mjs';
import { openJournal, atomicWrite } from '../execution/journal.mjs';
import { fetchCredentialJson } from '../node-credentials/client.mjs';
import { readPrivateNodeJson } from '../node-credentials/files.mjs';
import { readRegular, sha256 } from '../node-install/package.mjs';
import { baselineRestored, composeResult, loadTarget } from './compose.mjs';
import { isUuid } from '../../cloud/catalog-contract.mjs';

function verified(value, scope) {
  const input = plan(value, scope), { planDigest, ...fields } = input;
  checkVps(planDigest === `sha256:${sha256(JSON.stringify(fields))}`);
  return input;
}
function resultFor(input, { outcome, code }) {
  return receipt({ protocolVersion: 2, requestId: input.request.requestId, planDigest: input.planDigest,
    outcome, image: outcome === 'healthy' ? input.request.image : null, ...(code ? { code } : {}) }, input);
}
function project(events, scope) {
  checkVps(Array.isArray(events) && events.length <= 304);
  const ids = new Set(); let pending = null, blocked = null, highWater = -1;
  for (const [index, event] of events.entries()) {
    checkVps(event.revision === index + 1);
    if (blocked) {
      exact(event, ['kind', 'revision', 'requestId', 'planDigest']);
      checkVps(event.kind === 'resolved' && canResolve(blocked.receipt) && event.requestId === blocked.receipt.requestId &&
        event.planDigest === blocked.input.planDigest);
      blocked = null;
    } else if (event.kind === 'archive') {
      exact(event, ['kind', 'revision', 'requestId', 'hash', 'highWater']);
      checkVps(index === 0 && isUuid(event.requestId) && typeof event.hash === 'string' && /^[a-f0-9]{64}$/.test(event.hash) &&
        Number.isSafeInteger(event.highWater) && event.highWater >= 0);
      highWater = event.highWater;
    } else if (event.kind === 'started') {
      exact(event, ['kind', 'revision', 'input']);
      const input = verified(event.input, scope);
      checkVps(!pending && !ids.has(input.request.requestId) && input.request.revision > highWater);
      highWater = input.request.revision;
      ids.add(input.request.requestId); pending = { input };
    } else if (event.kind === 'result') {
      exact(event, ['kind', 'revision', 'receipt']); checkVps(pending && !pending.receipt);
      pending.receipt = receipt(event.receipt, pending.input);
    } else {
      exact(event, ['kind', 'revision', 'requestId', 'status']);
      checkVps(event.kind === 'ack' && pending?.receipt && event.requestId === pending.receipt.requestId &&
        (event.status === 'unknown' || event.status === pending.receipt.outcome));
      blocked = event.status === 'unknown' ? pending : null; pending = null;
    }
  }
  return { pending, blocked, ids, highWater };
}

const history = (directory, id) => join(directory, `vps-${id}.json`);
function compactHistory(directory, binding, scope, events) {
  const state = project(events, scope);
  const anchor = events[0]?.kind === 'archive' ? events[0] : null;
  let hash = anchor?.hash ?? binding;
  if (anchor) checkVps(sha256(readRegular(history(directory, anchor.requestId), 16384, true)) === hash);
  if (state.pending || state.blocked || events.length < 300) return;
  // One immutable record per acknowledged request: O(1) replay check even after compaction.
  // A crash before ledger replacement may leave an exact prefix. Never overwrite a mismatch.
  let start = anchor ? 1 : 0, checkpoint;
  for (let i = start; i < events.length && events.length - start > 150; i++) {
    const e = events[i];
    if (e.kind !== 'resolved' && !(e.kind === 'ack' && e.status !== 'unknown')) continue;
    const requestId = e.requestId, file = history(directory, requestId);
    const bytes = Buffer.from(JSON.stringify({ binding, previous: hash, events: events.slice(start, i + 1) }));
    if (lstatSync(file, { throwIfNoEntry: false })) checkVps(readRegular(file, 16384, true).equals(bytes));
    else atomicWrite(directory, file, bytes);
    hash = sha256(bytes);
    checkpoint = { kind: 'archive', revision: 1, requestId, hash, highWater: events[start].input.request.revision };
    start = i + 1;
  }
  checkVps(checkpoint);
  return [checkpoint, ...events.slice(start).map((e, i) => ({ ...e, revision: i + 2 }))];
}

async function resolveBlocked(blocked, journal, policy, invoke, send) {
  if (!canResolve(blocked.receipt)) return 'unknown';
  const { requestId, planDigest } = blocked.receipt;
  async function resolution(revision) {
    const result = await send('resolution', { requestId, planDigest, revision });
    exact(result, ['requestId', 'planDigest', 'status', ...(result.status === 'inspect' ? ['revision'] : [])]);
    checkVps(result.requestId === requestId && result.planDigest === planDigest);
    return result;
  }
  let result = await resolution(null);
  if (result.status === 'inspect') {
    checkVps(Number.isSafeInteger(result.revision) && result.revision > 0);
    const local = loadTarget(policy);
    if (!same(local.target, blocked.input.request.target) || !baselineRestored(local, blocked.input.request, invoke)) return 'unknown';
    checkVps(same(loadTarget(policy), local));
    result = await resolution(result.revision);
  }
  if (result.status === 'unknown') return 'unknown';
  checkVps(result.status === 'aborted');
  journal.append({ kind: 'resolved', requestId, planDigest });
  return 'aborted';
}

// One call owns the journal lock until the receipt is acknowledged or transport fails.
export async function vpsStep({ file, expectedOrigin, directory, policy, fetcher = fetch, invoke }) {
  const credential = nodeCredential(readPrivateNodeJson(file), expectedOrigin);
  const { origin, ownerId, nodeId, enrollmentId, role } = credential, scope = { ownerId, nodeId, enrollmentId };
  checkVps(role === 'execute');
  async function send(operation, body) {
    const response = await fetchCredentialJson(fetcher, `${origin}/node/v2/vps/execute/${ownerId}/${nodeId}/${enrollmentId}/${operation}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), body: JSON.stringify(body),
      headers: { authorization: `Bearer ${credential.token}`, 'content-type': 'application/json' },
    });
    exact(response, ['ownerId', 'nodeId', 'enrollmentId', 'result']);
    checkVps(Object.keys(scope).every(key => scope[key] === response[key]));
    return response.result;
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const privatePath = stat => stat.uid === process.getuid() && !(stat.mode & 0o077);
  const dir = lstatSync(directory), fileStat = lstatSync(join(directory, 'ledger.json'), { throwIfNoEntry: false });
  checkVps(dir.isDirectory() && privatePath(dir) && (!fileStat || fileStat.isFile() && privatePath(fileStat)));
  const binding = sha256(JSON.stringify(['vps-compose/v1', origin, scope]));
  const journal = openJournal(directory, binding, events => project(events, scope), {
    compact: events => compactHistory(directory, binding, scope, events),
  });
  try {
    const { pending, blocked, ids, highWater } = project(journal.read(), scope);
    if (blocked) return await resolveBlocked(blocked, journal, policy, invoke, send);
    let proof = pending?.receipt;
    if (!pending) {
      const local = loadTarget(policy);
      const response = await send('poll', { protocolVersion: 2, target: local.target });
      if (response.status !== 'delivery') {
        exact(response, ['status']); checkVps(['idle', 'claimed', 'unknown'].includes(response.status));
        return response.status;
      }
      exact(response, ['status', 'input', 'expiresAt']);
      checkVps(Number.isSafeInteger(response.expiresAt) && response.expiresAt > Date.now() && response.expiresAt <= Date.now() + 960_000);
      const input = verified(response.input, scope);
      checkVps(input.request.revision > highWater && !ids.has(input.request.requestId) && same(local.target, input.request.target));
      checkVps(!lstatSync(history(directory, input.request.requestId), { throwIfNoEntry: false }));
      journal.append({ kind: 'started', input });
      proof = resultFor(input, composeResult(local, input.request, invoke, () => loadTarget(policy), response.expiresAt));
    } else if (!proof) proof = resultFor(pending.input, { outcome: 'unknown' });
    if (!pending?.receipt) journal.append({ kind: 'result', receipt: proof });
    const ack = await send('report', proof);
    exact(ack, ['requestId', 'status']);
    journal.append({ kind: 'ack', requestId: ack.requestId, status: ack.status });
    return ack.status;
  } finally { journal.close(); }
}
