import { signSession, sameProof } from './access.mjs';
import { reply } from './api-response.mjs';
import { connectionsEnabled } from './connections-api.mjs';
import { exact } from './protocol.mjs';
import { checkVps } from './vps-contract.mjs';

export const sshEnabled = env => env.ENABLE_SSH_PUSH === 'yes' && connectionsEnabled(env);
export async function sshRequest(request, env, session, readBody) {
  if (!sshEnabled(env)) return reply({ error: 'ssh-disabled' }, 503);
  const url = new URL(request.url);
  const match = /^\/api\/admin\/ssh(?:\/(add|generate|verify|rotate|disable|releases|preview|submit|cancel|reconcile|abort|nginx-binding))?$/.exec(url.pathname);
  if (!match || url.search || request.method !== (match[1] ? 'POST' : 'GET')) return reply({ error: 'ssh-route' }, 404);
  if (!session.email || session.management || session.automation || session.apiKey || (match[1] &&
    (request.headers.get('origin') !== session.origin || !sameProof(request.headers.get('x-csrf-token'), await signSession(session, 'csrf', null))))) {
    return reply({ error: 'ssh-denied' }, 403);
  }
  try {
    const op = match[1] ?? 'list', owner = session.actor;
    const vault = env.CONNECTIONS.get(env.CONNECTIONS.idFromName(`connections/v1/${owner}`));
    const input = match[1] ? await readBody(request, ['add','rotate'].includes(op) ? 24576 : 16384) : null;
    if (op === 'submit') {
      exact(input, ['plan','expiresAt','confirmation','credentials']);
      const { plan, expiresAt, confirmation } = input;
      checkVps(Number.isSafeInteger(expiresAt) && expiresAt > Date.now() && expiresAt <= Date.now()+120000 &&
        sameProof(confirmation, await signSession(session, 'ssh-push', [plan, expiresAt])));
    }
    const result = await vault.ssh(owner, op, input);
    if (op === 'preview') {
      if (result.errorCode) return reply({ error: 'ssh-preflight-failed', code: result.errorCode }, 409);
      const expiresAt = Date.now() + 120000;
      return reply({ owner, plan: result, expiresAt, confirmation: await signSession(session, 'ssh-push', [result, expiresAt]) });
    }
    return reply({ owner, ...result });
  } catch { return reply({ error: 'ssh-rejected-or-uncertain' }, 409); }
}
