import { exact } from './protocol.mjs';
import { isUuid } from './catalog-contract.mjs';
import { nodeContext } from './node-protocol.mjs';

export function checkVps(ok) { if (!ok) throw new Error('invalid VPS deployment or binding'); }
export const digest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
export const composeName = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(value);
export const repositoryName = value => typeof value === 'string' && value.length <= 180 &&
  /^[a-z0-9]+(?:[.-][a-z0-9]+)+(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/.test(value);
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const slot = t => `${t.project}/${t.service}`;

// Only the public selection crosses the wire. Files, environment and Docker options stay local.
export function offer(value) {
  exact(value, ['project', 'service', 'repository', 'specDigest', 'digests']);
  const { project, service, repository, specDigest, digests } = value;
  checkVps(composeName(project) && composeName(service) && repositoryName(repository) && digest(specDigest));
  checkVps(Array.isArray(digests) && digests.length > 0 && digests.length <= 8 && digests.every(digest) && new Set(digests).size === digests.length);
  return { project, service, repository, specDigest, digests: [...digests] };
}

export function selection(value) {
  exact(value, ['requestId', 'revision', 'target', 'action', 'image', 'previous']);
  const { requestId, revision, action, image, previous } = value, target = offer(value.target);
  checkVps(isUuid(requestId) && Number.isSafeInteger(revision) && revision >= 0 && target.digests.includes(image));
  checkVps(['deploy', 'update', 'verify'].includes(action) && (action === 'update'
    ? target.digests.includes(previous) && previous !== image : previous === null));
  return { requestId, revision, target, action, image, previous };
}

export function planFields(scope, request) {
  const { ownerId, nodeId, enrollmentId } = scope;
  checkVps(isUuid(enrollmentId));
  return { protocolVersion: 2, operation: 'vps-compose', ...nodeContext({ ownerId, nodeId }), enrollmentId, request: selection(request) };
}
export function plan(value, scope) {
  exact(value, ['protocolVersion', 'operation', 'ownerId', 'nodeId', 'enrollmentId', 'request', 'planDigest']);
  const fields = planFields(scope, value.request);
  checkVps(digest(value.planDigest) && Object.keys(fields).every(k => k === 'request' || fields[k] === value[k]));
  return { ...fields, planDigest: value.planDigest };
}
export function receipt(value, input) {
  const diagnostic = Object.hasOwn(value, 'code');
  exact(value, ['protocolVersion', 'requestId', 'planDigest', 'outcome', 'image', ...(diagnostic ? ['code'] : [])]);
  const { protocolVersion, requestId, planDigest, outcome, image } = value;
  checkVps(protocolVersion === 2 && requestId === input.request.requestId && planDigest === input.planDigest);
  checkVps(['healthy', 'rejected', 'unknown'].includes(outcome) && image === (outcome === 'healthy' ? input.request.image : null));
  if (diagnostic) {
    const allowed = outcome === 'rejected' ? ['PREFLIGHT_FAILED', 'CONFIG_INVALID', 'DEPENDENCY_UNHEALTHY', 'IMAGE_PULL_FAILED',
      'BASELINE_CHANGED', 'VERIFY_FAILED'] : outcome === 'unknown' ? ['COMPOSE_EXIT', 'COMPOSE_UNCONFIRMED', 'POSTCHECK_FAILED'] : [];
    checkVps(allowed.includes(value.code) && (outcome !== 'unknown' || input.request.action !== 'verify'));
  }
  return { protocolVersion, requestId, planDigest, outcome, image, ...(diagnostic ? { code: value.code } : {}) };
}

export const canResolve = proof => proof?.outcome === 'unknown' && ['COMPOSE_EXIT', 'POSTCHECK_FAILED'].includes(proof.code);
