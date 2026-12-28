import { isUuid } from '../cloud/catalog-contract.mjs';
import { joinChallengeDigest } from '../cloud/enrollment-contract.mjs';
import { deploymentConflict } from '../public/cloud-admin/deployment-conflict.mjs';

const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const httpsOrigin = value => typeof value === 'string' && value.startsWith('https://') && new URL(value).origin === value;

// No automatic retries or implicit confirmations. Preserve errors and task IDs for explicit reconciliation.
export async function openManagementClient({ origin, apiKey, ownerId }, { fetchImpl = fetch, signal } = {}) {
  if (!httpsOrigin(origin) || !hex(ownerId) || typeof apiKey !== 'string' || !/^sbm_[a-f0-9]{64}$/.test(apiKey)) {
    throw new Error('invalid management configuration');
  }
  async function send(path, body, csrf) {
    if (typeof path !== 'string' || !/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(path)) throw new Error('invalid management path');
    const timeout = AbortSignal.timeout(120000);
    const response = await fetchImpl(origin + '/api/v1/admin' + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { authorization: 'Bearer ' + apiKey, ...(body === undefined ? {} : {
        origin, 'content-type': 'application/json', 'x-csrf-token': csrf,
      }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(`management request failed: HTTP ${response.status}`);
      error.status = response.status;
      error.code = result?.error;
      throw Object.assign(error, deploymentConflict(response.status, path, body?.taskId, result));
    }
    return result;
  }
  const { csrf, authentication, adminOrigin, routes, ownerId: actor } = await send('/session');
  if (actor !== ownerId || !hex(csrf) || authentication?.type !== 'management-api-key' ||
      (authentication.expiresAt !== null && (!Number.isSafeInteger(authentication.expiresAt) || authentication.expiresAt <= Date.now())) ||
      !httpsOrigin(adminOrigin) || adminOrigin === origin) throw new Error('invalid management session');
  return {
    ownerId, adminOrigin, routes, expiresAt: authentication.expiresAt,
    get: path => send(path),
    async post(path, body) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid management body');
      return send(path, body, csrf);
    },
    // Generate only on the client. Save seed privately before sending the separate authorization body.
    async prepareEnrollment(nodeId, revision) {
      if (!isUuid(nodeId) || !Number.isSafeInteger(revision) || revision < 0) throw new Error('invalid enrollment target');
      const challenge = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
      const id = crypto.randomUUID();
      const challengeDigest = await joinChallengeDigest({ ownerId, nodeId }, id, challenge);
      return { seed: { protocolVersion: 2, origin: adminOrigin, ownerId, nodeId, enrollmentId: id, challenge },
        authorization: { id, revision, serverId: nodeId, challengeDigest } };
    },
  };
}
