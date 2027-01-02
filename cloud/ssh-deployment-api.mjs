import { signSession, sameProof } from './access.mjs';
import { reply } from './api-response.mjs';
import { isUuid } from './catalog-contract.mjs';
import { exact } from './protocol.mjs';
import { sshEnabled } from './ssh-api.mjs';
import { checkVps as need, digest } from './vps-contract.mjs';
import { checkRelease } from './ssh-releases.mjs';
import { declaration } from './ssh-nginx.mjs';

const targetKeys = ['connection','project','app','port'];
const parentKeys = ['instanceId','previousTaskId'];
const operations = ['versions','releases','plan','verify','submit','state','reconcile'];
export const sshCapabilities = env => ({ sshCompose: sshEnabled(env) ? ['services', ...operations] : [],
  sshNginx: sshEnabled(env) ? ['nginx','plan','verify','submit','state','reconcile'] : [] });
export function sshDeploymentRoute(method, route) {
  if (method === 'GET' && route === '/ssh/services') return 'services';
  if (method === 'POST') return [...operations,'nginx'].find(op => route === '/ssh/' + op);
}

export function checkSshTargets(targets) {
  need(Array.isArray(targets) && targets.length > 0 && targets.length <= 10);
  const seen = new Set();
  for (const target of targets) {
    exact(target, targetKeys);
    const { connection, project, app, port } = target;
    need(isUuid(connection) && typeof project === 'string' && /^sb-[a-z][a-z0-9-]{0,30}$/.test(project) &&
      typeof app === 'string' && /^[a-z][a-z0-9-]{1,39}$/.test(app) && Number.isInteger(port) && port >= 1024 && port <= 65535);
    const slot = `${connection}/${project}`;
    need(!seen.has(slot)); seen.add(slot);
  }
}

function authorize(targets, value) {
  need(targets.some(t => targetKeys.every(k => t[k] === value[k])));
}

function draftFor(op, input) {
  const { instanceId, previousTaskId, ...draft } = input;
  const { action, image, app } = draft;
  const keys = [...targetKeys,...parentKeys,'action','image'];
  if (Object.hasOwn(input,'nginx')) {
    need(['nginx','verify','update'].includes(action));
    declaration(input.nginx);
    keys.push('nginx');
  }
  if (op === 'plan' && action === 'nginx') {
    exact(input,keys); need(input.nginx && digest(image));
  } else if (op === 'verify' || action === 'rollback') {
    exact(input, keys);
    need(action === (op === 'verify' ? 'verify' : 'rollback') && digest(image));
  } else {
    need(['install','update'].includes(action));
    if (Object.hasOwn(input,'release')) {
      exact(input, [...keys,'release']);
      need(app === 'gateway-standalone' && image === null);
      checkRelease(input.release);
    } else if (Object.hasOwn(input,'commit')) {
      exact(input, [...keys,'commit']);
      need(image === null);
    } else {
      exact(input, [...keys,'artifact']);
      need(digest(image)); checkRelease(input.artifact);
    }
  }
  need(action === 'install' ? instanceId === null && previousTaskId === null : isUuid(instanceId) && isUuid(previousTaskId));
  return { ...draft, taskId: crypto.randomUUID() };
}

export async function sshDeploymentRequest(env, session, op, input) {
  const targets = session.apiKey?.sshTargets;
  if (!targets || session.management || session.automation) return reply({ error:'ssh-denied' },403);
  if (!sshEnabled(env)) return reply({ error:'ssh-disabled' },503);
  const owner = session.actor;
  const vault = env.CONNECTIONS.get(env.CONNECTIONS.idFromName(`connections/v1/${owner}`));
  const call = (action, data) => vault.ssh(owner, action, data);
  // A Bearer holder must not be able to mint a plan. Bind the complete target grant
  // and use a server-only proof, scoped separately from Access and cloud tickets.
  const proof = (plan, expiresAt) => signSession({ ...session, proofKey: env.CONNECTIONS_ENCRYPTION_KEY },
    'deployment-ssh-v1', [targets,plan,expiresAt]);
  try {
    if (op === 'services') return reply(await call('deployment-index', { targets }));
    if (op === 'state' || op === 'reconcile') {
      exact(input, ['taskId',...parentKeys]);
      return reply(await call('deployment-state', { targets, ref:input, reconcile:op === 'reconcile' }));
    }
    if (op === 'submit') {
      exact(input, ['plan','expiresAt','confirmation','credentials']);
      const { plan, expiresAt, confirmation, credentials } = input;
      need(Number.isSafeInteger(expiresAt) && expiresAt > Date.now() && expiresAt <= Date.now()+120000 &&
        sameProof(confirmation, await proof(plan,expiresAt)));
      authorize(targets, { ...plan, app:plan.profile.id });
      if (credentials !== null) {
        exact(credentials, ['management','apiKey']);
        need(Object.values(credentials).every(v => typeof v === 'string' && !/sb[km]_[a-f0-9]{64}/.test(v)));
      }
      const result = await call('submit', { plan, expiresAt, credentials });
      return reply({ ...result, instanceId:plan.instance, previousTaskId:plan.head });
    }
    authorize(targets, input);
    if (op === 'versions' || op === 'releases' || op === 'nginx') {
      exact(input, [...targetKeys,...parentKeys]);
      return reply(await call('deployment-version', { target:input, releases:op === 'releases', nginx:op === 'nginx' }));
    }
    const draft = draftFor(op,input);
    const plan = await call('deployment-preview', { draft, instanceId:input.instanceId, previousTaskId:input.previousTaskId });
    if (plan.errorCode) return reply({ error:'ssh-preflight-failed', code:plan.errorCode },409);
    const expiresAt = Math.min(Date.now()+120000,session.apiKey.expiresAt ?? Infinity);
    return reply({ taskId:plan.taskId, instanceId:plan.instance, previousTaskId:plan.head,
      plan, expiresAt, confirmation:await proof(plan,expiresAt) });
  } catch { return reply({ error:'ssh-rejected-or-uncertain' },409); }
}
