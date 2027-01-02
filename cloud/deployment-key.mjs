import { signSession, sameProof } from './access.mjs';
import { adminConnectionsRequest } from './connections-api.mjs';
import { adminDeploymentRequest } from './deployment-api.mjs';
import { sbaDigest, sbaPolicy } from './sba-control.mjs';
import { managementKeyRequest } from './management-key.mjs';
import { checkSshTargets, sshDeploymentRoute, sshDeploymentRequest, sshCapabilities } from './ssh-deployment-api.mjs';

const prefix = '/api/v1';
const maximumLifetime = 90 * 86400000;
const getRoutes = new Set(['/session', '/connections', '/resources', '/deployments', '/deployments/services']);
const postRoutes = new Set(['catalog', 'versions', 'application', 'plan', 'submit', 'state', 'reconcile', 'service-state', 'verify', 'restart-plan', 'restart-submit'].map(route => '/deployments/' + route));
import { reply } from './api-response.mjs';

// 先截获整个 /api/v1，再将 /admin 分给独立管理授权。禁用或校验失败也不回退到 Access。
export function isDeploymentKeyRequest(request, _env) {
  const path = new URL(request.url).pathname;
  return path === prefix || path.startsWith(prefix + '/');
}

function deploymentGrant(env) {
  const origin = env.SBA_API_ORIGIN;
  if (env.ENABLE_ADMIN !== 'yes' || typeof origin !== 'string' || origin.length > 2048) throw new Error('disabled');
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password ||
    origin === env.ADMIN_ORIGIN || origin === sbaPolicy(env).runnerOrigin ||
    typeof env.SBA_DEPLOYMENT_API !== 'string' || env.SBA_DEPLOYMENT_API.length > 2048) throw new Error('disabled');
  const grant = JSON.parse(env.SBA_DEPLOYMENT_API), keys = ['ownerActor', 'keySha256', 'issuedAt', 'expiresAt'];
  if (grant && Object.hasOwn(grant, 'sshTargets')) {
    checkSshTargets(grant.sshTargets);
    keys.push('sshTargets');
  }
  const now = Date.now();
  if (!grant || typeof grant !== 'object' || Array.isArray(grant) || Object.keys(grant).length !== keys.length ||
    !keys.every(key => Object.hasOwn(grant, key)) ||
    ![grant.ownerActor, grant.keySha256].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
    !Number.isSafeInteger(grant.issuedAt) || grant.issuedAt <= 0 || grant.issuedAt > now ||
    (grant.expiresAt !== null && (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now ||
      grant.expiresAt > grant.issuedAt + maximumLifetime))) throw new Error('disabled');
  return { origin, grant };
}

export async function deploymentKeyRequest(request, env, readBody) {
  const path = new URL(request.url).pathname;
  if (path === '/api/v1/admin' || path.startsWith('/api/v1/admin/')) return managementKeyRequest(request, env, readBody);
  let origin, grant;
  try { ({ origin, grant } = deploymentGrant(env)); }
  catch { return reply({ error: 'deployment-api-disabled' }, 403); }
  const url = new URL(request.url), route = url.pathname.slice(prefix.length);
  if (!isDeploymentKeyRequest(request, env) || url.origin !== origin || url.href.includes('?') || request.headers.has('cookie') ||
    (request.headers.has('origin') && request.headers.get('origin') !== origin) ||
    (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'none')) return reply({ error: 'deployment-api-denied' }, 403);
  const authorization = request.headers.get('authorization');
  if (typeof authorization !== 'string' || !/^Bearer sbk_[a-f0-9]{64}$/.test(authorization)) return reply({ error: 'deployment-api-unauthorized' }, 401);
  const token = authorization.slice(7);
  if (!sameProof(await sbaDigest(token), grant.keySha256)) return reply({ error: 'deployment-api-unauthorized' }, 401);
  const ssh = sshDeploymentRoute(request.method, route);
  if (!ssh && !(request.method === 'GET' && getRoutes.has(route)) && !(request.method === 'POST' && postRoutes.has(route))) return reply({ error: 'deployment-api-denied' }, 403);
  const session = { origin, actor: grant.ownerActor, token, apiKey: grant };
  try {
    if (request.method === 'GET' && route === '/session') {
      const vault = env.CONNECTIONS.get(env.CONNECTIONS.idFromName(`connections/v1/${session.actor}`));
      await vault.snapshot(session.actor);
      return reply({ csrf: await signSession(session, 'csrf', null), ownerId: session.actor,
        ...(grant.sshTargets ? { capabilities: sshCapabilities(env) } : {}),
        authentication: { type: 'deployment-api-key', expiresAt: grant.expiresAt } });
    }
    if (!ssh) url.pathname = '/api/admin' + route;
    const forwarded = ssh ? request : new Request(url, request);
    let input;
    if (request.method === 'POST') {
      if (request.headers.get('origin') !== origin || !sameProof(request.headers.get('x-csrf-token'), await signSession(session, 'csrf', null))) return reply({ error: 'refresh-session' }, 403);
      input = await readBody(forwarded, ssh ? 16384 : 131072);
      if ((route === '/deployments/plan' && !['application', 'preview'].includes(input?.action)) ||
        (route === '/deployments/submit' && input?.draft?.action !== 'preview')) return reply({ error: 'deployment-api-denied' }, 403);
    }
    if (ssh) return await sshDeploymentRequest(env, session, ssh, input);
    const cachedBody = async () => input;
    if (['/connections', '/resources'].includes(route)) return await adminConnectionsRequest(forwarded, env, session, cachedBody);
    return await adminDeploymentRequest(forwarded, env, session, cachedBody);
  } catch { return reply({ error: 'deployment-api-rejected' }, 409); }
}
