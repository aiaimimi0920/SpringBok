import { signSession, sameProof } from './access.mjs';
import { reply } from './api-response.mjs';
import { nodeMailboxName } from './node-protocol.mjs';
import { isUuid } from './catalog-contract.mjs';
import { exact } from './protocol.mjs';
import { checkVps, planFields, plan } from './vps-contract.mjs';
import { sbaDigest } from './sba-control.mjs';

export const vpsEnabled = env => env.ENABLE_VPS_DEPLOYMENTS === 'yes' && env.ENABLE_NODE_MAILBOX === 'yes' &&
  env.ENABLE_NODE_CREDENTIALS === 'yes' && !!env.NODES;
const mailbox = (env, context) => env.NODES.get(env.NODES.idFromName(nodeMailboxName(context)));

export async function nodeVpsRequest(request, env, readBody) {
  if (!vpsEnabled(env)) return reply({ error: 'VPS disabled' }, 503);
  const url = new URL(request.url);
  const match = /^\/node\/v2\/vps\/execute\/([a-f0-9]{64})\/([a-f0-9-]{36})\/([a-f0-9-]{36})\/(poll|report|resolution)$/.exec(url.pathname);
  if (!match || !isUuid(match[2]) || !isUuid(match[3]) || request.method !== 'POST') return reply({ error: 'unknown VPS route' }, 404);
  const auth = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization') ?? '');
  if (!auth || url.protocol !== 'https:' || url.search || request.headers.has('cookie') ||
      (request.headers.has('origin') && request.headers.get('origin') !== url.origin)) return reply({ error: 'VPS denied' }, 403);
  try {
    const context = { ownerId: match[1], nodeId: match[2] };
    return reply(await mailbox(env, context).credentialVps(context, auth[1], match[3], match[4], await readBody(request)));
  } catch { return reply({ error: 'VPS denied or persistence uncertain' }, 409); }
}

export async function adminVpsRequest(request, env, session, readBody) {
  if (!vpsEnabled(env) || env.ENABLE_CATALOG !== 'yes' || !env.REGISTRY) return reply({ error: 'VPS disabled' }, 503);
  const url = new URL(request.url), match = /^\/api\/admin\/nodes\/([a-f0-9-]{36})\/vps(?:\/(preview|submit|cancel|authorize-abort))?$/.exec(url.pathname);
  if (!match || !isUuid(match[1]) || request.method !== (match[2] ? 'POST' : 'GET')) return reply({ error: 'unknown VPS route' }, 404);
  if (!session.email || session.management || session.automation || session.apiKey || url.search || (match[2] && (request.headers.get('origin') !== session.origin ||
      !sameProof(request.headers.get('x-csrf-token'), await signSession(session, 'csrf', null))))) return reply({ error: 'VPS denied' }, 403);
  try {
    const context = { ownerId: session.actor, nodeId: match[1] }, operation = match[2] ?? 'snapshot';
    const catalog = await env.REGISTRY.get(env.REGISTRY.idFromName(`catalog/v1/${session.actor}`)).snapshot(session.actor);
    checkVps(catalog.servers.some(server => server.id === context.nodeId && server.state === 'active'));
    const stub = mailbox(env, context), body = match[2] ? await readBody(request, 4096) : null;
    if (operation === 'preview') {
      const preview = await stub.adminVps(context, operation, body);
      const fields = planFields(preview, preview.result), expiresAt = Date.now() + 120_000;
      const input = { ...fields, planDigest: `sha256:${await sbaDigest(JSON.stringify(fields))}` };
      return reply({ input, expiresAt, confirmation: await signSession(session, 'vps-compose', [input, expiresAt]) });
    }
    if (operation === 'submit') {
      exact(body, ['input', 'expiresAt', 'confirmation']);
      const { expiresAt, confirmation } = body, input = plan(body.input, { ...context, enrollmentId: body.input.enrollmentId });
      checkVps(Number.isSafeInteger(expiresAt) && expiresAt > Date.now() && expiresAt <= Date.now() + 120_000 &&
        sameProof(confirmation, await signSession(session, 'vps-compose', [input, expiresAt])));
      return reply(await stub.adminVps(context, operation, input));
    }
    return reply(await stub.adminVps(context, operation, body));
  } catch { return reply({ error: 'VPS rejected, stale or persistence uncertain' }, 409); }
}
