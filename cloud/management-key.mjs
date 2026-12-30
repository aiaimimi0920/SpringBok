import { sameProof, signSession } from './access.mjs';
import { adminOperation } from './admin.mjs';
import { isUuid } from './catalog-contract.mjs';
import { deploymentActions } from './deployment-api.mjs';
import { recoveryEnabled, recoverySnapshot } from './control-recovery.mjs';
import { exactSba, requireSba, sbaDigest } from './sba-control.mjs';

const prefix = '/api/v1/admin';
const routes = {
  GET: ['/session', '/state', '/connections', '/resources', '/deployments', '/deployments/services',
    '/servers', '/services', '/sba/state', '/enrollments/{serverId}', '/nodes/{serverId}/heartbeat', '/nodes/{serverId}/telemetry'],
  POST: ['/preview', '/submit', '/connections', '/resources', '/servers', '/services', '/enrollments',
    '/enrollments/reconcile', '/sba/preview', '/sba/submit', '/sba/reconcile',
    ...deploymentActions.map(action => '/deployments/' + action)],
};
import { reply } from './api-response.mjs';

function allowed(method, route) {
  if (method === 'POST') return routes.POST.includes(route);
  if (method !== 'GET') return false;
  const parts = route.split('/');
  if (parts[1] === 'nodes' || parts[1] === 'enrollments') {
    if (!isUuid(parts[2])) return false;
    parts[2] = '{serverId}';
  }
  return routes.GET.includes(parts.join('/'));
}

// Separate server grant. Never interpret an existing deployment key as an administrator.
function managementGrant(env) {
  const origin = env.SBA_API_ORIGIN, admin = env.ADMIN_ORIGIN;
  for (const value of [origin, admin]) {
    requireSba(typeof value === 'string' && value.length <= 2048 && value.startsWith('https://') && new URL(value).origin === value);
  }
  requireSba(env.ENABLE_ADMIN === 'yes' && origin !== admin);
  if (env.SBA_POLICY !== undefined || env.ENABLE_SBA === 'yes') {
    const { runnerOrigin } = JSON.parse(env.SBA_POLICY);
    requireSba(new URL(runnerOrigin).origin === runnerOrigin && runnerOrigin !== origin);
  }
  requireSba(typeof env.SBA_MANAGEMENT_API === 'string' && env.SBA_MANAGEMENT_API.length <= 2048);
  const grant = JSON.parse(env.SBA_MANAGEMENT_API);
  exactSba(grant, ['ownerActor', 'keySha256', 'proofKey', 'issuedAt', 'expiresAt']);
  const fields = [grant.ownerActor, grant.keySha256, grant.proofKey];
  requireSba(fields.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) && new Set(fields).size === fields.length);
  const now = Date.now();
  requireSba(Number.isSafeInteger(grant.issuedAt) && grant.issuedAt > 0 && grant.issuedAt <= now);
  requireSba(grant.expiresAt === null || (Number.isSafeInteger(grant.expiresAt) &&
    grant.expiresAt > now && grant.expiresAt - grant.issuedAt <= 86400000));
  return { grant, origin };
}

export async function managementKeyRequest(request, env, readBody) {
  let grant, origin;
  try { ({ grant, origin } = managementGrant(env)); }
  catch { return reply({ error: 'management-api-disabled' }, 403); }
  const url = new URL(request.url), route = url.pathname.slice(prefix.length), headers = request.headers;
  if (url.origin !== origin || url.href.includes('?') || headers.has('cookie') || headers.has('cf-access-jwt-assertion') ||
      (headers.has('origin') && headers.get('origin') !== origin) ||
      (headers.has('sec-fetch-site') && headers.get('sec-fetch-site') !== 'none')) return reply({ error: 'management-api-denied' }, 403);
  const authorization = headers.get('authorization');
  if (!/^Bearer sbm_[a-f0-9]{64}$/.test(authorization) || !sameProof(await sbaDigest(authorization.slice(7)), grant.keySha256)) {
    return reply({ error: 'management-api-unauthorized' }, 401);
  }
  const recovery = recoveryEnabled(env), snapshot = '/recovery-snapshot';
  if (!allowed(request.method, route) && !(recovery && request.method === 'GET' && route === snapshot)) return reply({ error: 'management-api-denied' }, 403);
  const session = { actor: grant.ownerActor, origin, management: grant, proofKey: grant.proofKey };
  try {
    if (route === '/session') return reply({ ownerId: session.actor, csrf: await signSession(session, 'csrf', null),
      authentication: { type: 'management-api-key', expiresAt: grant.expiresAt }, adminOrigin: env.ADMIN_ORIGIN,
      routes: recovery ? { ...routes, GET: [...routes.GET, snapshot] } : routes });
    if (route === snapshot) return reply(await recoverySnapshot(env, session.actor));
    // Preserve each handler's own CSRF, body limits, confirmation and feature gates. Do not forward credentials.
    url.pathname = '/api/admin' + route;
    const forwarded = new Request(url, request);
    forwarded.headers.delete('authorization');
    return await adminOperation(forwarded, env, session, readBody);
  } catch { return reply({ error: 'management-api-rejected-or-unconfirmed' }, 409); }
}
