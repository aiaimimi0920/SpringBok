import { exactSba, requireSba } from './sba-control.mjs';
import { sameProof, signSession } from './access.mjs';
import { connectedEnabled } from './connected-api.mjs';

export async function serviceObservationRequest(env, vault, session, action, input) {
  requireSba(connectedEnabled(env) && !session.automation);
  const confirm = (operationId, digest, expiresAt) => signSession(session, 'service-observe', [operationId, digest, expiresAt]);
  if (action === 'observe-plan') {
    const plan = await vault.observationPlan(session.actor, input), operationId = 'dc-' + crypto.randomUUID().replaceAll('-', '');
    const expiresAt = Date.now() + 120000;
    return { operationId, plan, expiresAt, confirmation: await confirm(operationId, plan.digest, expiresAt) };
  }
  exactSba(input, ['operationId', 'plan', 'expiresAt', 'confirmation']);
  const { operationId, plan, expiresAt, confirmation } = input;
  requireSba(Number.isSafeInteger(expiresAt) && expiresAt > Date.now() && expiresAt <= Date.now() + 120000 &&
    sameProof(confirmation, await confirm(operationId, plan.digest, expiresAt)));
  return vault.recordObservation(session.actor, { operationId, plan, expiresAt });
}
