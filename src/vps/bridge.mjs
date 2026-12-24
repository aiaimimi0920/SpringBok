import { mkdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { exact } from '../../cloud/protocol.mjs';
import { nodeCredential } from '../../cloud/credential-contract.mjs';
import { checkVps, plan, receipt, same } from '../../cloud/vps-contract.mjs';
import { openJournal } from '../execution/journal.mjs';
import { fetchCredentialJson } from '../node-credentials/client.mjs';
import { readPrivateNodeJson } from '../node-credentials/files.mjs';
import { sha256 } from '../node-install/package.mjs';
import { executeCompose, loadTarget } from './compose.mjs';

function verified(value, scope) {
  const input = plan(value, scope), { planDigest, ...fields } = input;
  checkVps(planDigest === `sha256:${sha256(JSON.stringify(fields))}`);
  return input;
}
function resultFor(input, outcome) {
  return receipt({ protocolVersion: 2, requestId: input.request.requestId, planDigest: input.planDigest,
    outcome, image: outcome === 'healthy' ? input.request.image : null }, input);
}
function project(events, scope) {
  checkVps(Array.isArray(events) && events.length <= 300);
  const ids = new Set(); let pending = null, blocked = false;
  for (const [index, event] of events.entries()) {
    checkVps(!blocked && event.revision === index + 1);
    if (event.kind === 'started') {
      exact(event, ['kind', 'revision', 'input']);
      const input = verified(event.input, scope);
      checkVps(!pending && !ids.has(input.request.requestId));
      ids.add(input.request.requestId); pending = { input };
    } else if (event.kind === 'result') {
      exact(event, ['kind', 'revision', 'receipt']); checkVps(pending && !pending.receipt);
      pending.receipt = receipt(event.receipt, pending.input);
    } else {
      exact(event, ['kind', 'revision', 'requestId', 'status']);
      checkVps(event.kind === 'ack' && pending?.receipt && event.requestId === pending.receipt.requestId &&
        (event.status === 'unknown' || event.status === pending.receipt.outcome));
      pending = null; blocked = event.status === 'unknown';
    }
  }
  return { pending, blocked, ids };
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
  const journal = openJournal(directory, sha256(JSON.stringify(['vps-compose/v1', origin, scope])), events => project(events, scope));
  try {
    const { pending, blocked, ids } = project(journal.read(), scope);
    if (blocked) return 'unknown';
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
      checkVps(!ids.has(input.request.requestId) && same(local.target, input.request.target));
      journal.append({ kind: 'started', input });
      proof = resultFor(input, executeCompose(local, input.request, invoke, () => loadTarget(policy), response.expiresAt));
    } else if (!proof) proof = resultFor(pending.input, 'unknown');
    if (!pending?.receipt) journal.append({ kind: 'result', receipt: proof });
    const ack = await send('report', proof);
    exact(ack, ['requestId', 'status']);
    journal.append({ kind: 'ack', requestId: ack.requestId, status: ack.status });
    return ack.status;
  } finally { journal.close(); }
}
