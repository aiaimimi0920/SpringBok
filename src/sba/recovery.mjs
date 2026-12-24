// Public, immutable recovery input. Never transport a raw lock, ETag or provider data.
const check = value => { if (!value) throw new Error('SBA_RECOVERY_INVALID'); };
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const task = value => typeof value === 'string' && /^dc-[a-f0-9]{32}$/.test(value);
const exact = (v, keys) => check(v && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k)));
export const recoveryModes = ['retry', 'resume', 'recover', 'rollback'];
export function validateRecovery(request, compare) {
  const c = request.context;
  exact(c, ['mode','instanceId','parentTaskId','parentRunId','requestDigest','resultDigest','journalDigest',
    'inventoryDigest','evidenceDigest','lockDigest','stage','completed','versions']);
  check(request.schemaVersion === 3 && task(request.taskId) && task(c.instanceId) && task(c.parentTaskId) &&
    ![c.instanceId,c.parentTaskId].includes(request.taskId) && Number.isSafeInteger(c.parentRunId) && c.parentRunId > 0);
  check(recoveryModes.includes(c.mode) && [c.requestDigest,c.resultDigest,c.journalDigest,c.inventoryDigest,
    c.evidenceDigest,c.lockDigest].every(digest));
  const stage = id => typeof id === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(id);
  check(stage(c.stage) && Array.isArray(c.completed) && c.completed.length <= 32 && c.completed.every(stage) &&
    new Set(c.completed).size === c.completed.length && !c.completed.includes(c.stage));
  check(Array.isArray(c.versions) && c.versions.length > 0 && c.versions.length <= 48);
  const keys = new Set();
  for (const row of c.versions) {
    exact(row,['key','versionDigest']);
    check(typeof row.key === 'string' && /^(resource-[a-zA-Z0-9_-]{1,64}|target-\d{1,3})$/.test(row.key) &&
      !keys.has(row.key) && digest(row.versionDigest));
    keys.add(row.key);
  }
  const order = compare(request.applicationVersion, request.previous.applicationVersion);
  check(c.mode === 'rollback' ? order < 0 && request.sourceSha !== request.previous.sourceSha :
    order === 0 && request.sourceSha === request.previous.sourceSha);
  check(new TextEncoder().encode(JSON.stringify(request)).length <= 49152);
}

export function validateRecoveryResult(value, request) {
  check(value.status !== 'deployed-unverified');
  if (value.status !== 'succeeded') return;
  for (const id of ['lock-owner-verified','resource-versions-verified','data-preserved','service-ready',
    'lock-released',request.context.mode + '-completed']) check(value.checks.some(row => row.id === id && row.passed));
}
