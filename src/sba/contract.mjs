// 平台仅校验并调用应用契约，不解释迁移或业务实现。
import { PREVIEW_ACTIONS, previewAction, validatePreviewContext, validatePreviewResult } from './preview.mjs';
import { validateRepairs, validateRepairContext, validateRepairResult, repairedPreview } from './repair.mjs';
import { runtimeProfile } from './runtime.mjs';
import { repairedCleanup } from './cleanup-repair.mjs';
import { validateRecovery, validateRecoveryResult } from './recovery.mjs';
import { validatePipeline, validateExecution } from './pipeline.mjs';
export class SbaContractError extends Error {}
const fail = message => { throw new SbaContractError(message); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, required, optional = []) => {
  if (!object(value) || required.some(key => !Object.hasOwn(value, key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) fail('invalid contract fields');
};
const identifier = value => typeof value === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(value);
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
export const SBA_ACTIONS = Object.freeze(['deploy', 'update', 'verify']);
const reservedEnvironment = /^(?:GITHUB_|ACTIONS_|RUNNER_|SBA_|GIT_|NODE_|NPM_|PYTHON|DOTNET_)|^(?:PATH|PATHEXT|COMSPEC|SYSTEMROOT|SYSTEMDRIVE|WINDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|COMMONPROGRAMFILES|TEMP|TMP|TMPDIR|CI|LANG|LC_ALL|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|PSMODULEPATH|ENV|BASH_ENV)$/;

function versionParts(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(value)) fail('stable x.y.z version required');
  return value.split('.').map(Number);
}

export function compareVersions(left, right) {
  const a = versionParts(left), b = versionParts(right);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

export function validateManifest(value) {
  exact(value, ['schemaVersion', 'id', 'name', 'version', 'entrypoint', 'runtime', 'actions', 'secrets'], ['repairs','pipeline']);
  if (Object.hasOwn(value,'pipeline')) {
    if (value.schemaVersion !== 3) fail('pipeline requires v3');
    try { validatePipeline(value.pipeline); } catch { fail('invalid pipeline'); }
  }
  if (![2, 3].includes(value.schemaVersion)) fail('unsupported SBA schema; migrate v1 explicitly');
  if (!identifier(value.id) || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 100 || /[\x00-\x1f]/.test(value.name)) fail('invalid application identity');
  versionParts(value.version);
  // 入口相对 .sba；文件存在、符号链接和解析后边界由执行端另行检查。
  if (typeof value.entrypoint !== 'string' || !/^[a-zA-Z0-9_-]+\.(?:ps1|mjs)$/.test(value.entrypoint)) fail('entrypoint must be a .sba PowerShell or ES module file');
  exact(value.runtime, ['runner', 'powershell', 'python', 'node']);
  try { runtimeProfile(value.runtime); } catch { fail('unsupported SBA runtime'); }
  const actions = value.schemaVersion === 3 ? [...SBA_ACTIONS, ...PREVIEW_ACTIONS, ...(object(value.actions) && Object.hasOwn(value.actions, 'repair') ? ['repair'] : [])] : SBA_ACTIONS;
  if (value.schemaVersion === 3 && object(value.actions) && Object.hasOwn(value.actions, 'recover')) actions.push('recover');
  exact(value.actions, actions);
  for (const action of actions) {
    exact(value.actions[action], ['timeoutSeconds']);
    const timeout = value.actions[action].timeoutSeconds;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) fail('invalid action timeout');
  }
  if (!Array.isArray(value.secrets) || value.secrets.length > 20 || new Set(value.secrets).size !== value.secrets.length ||
      value.secrets.some(name => typeof name !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(name) || reservedEnvironment.test(name))) fail('invalid secret references');
  validateRepairs(value);
  return structuredClone(value);
}

export function validateRequest(value, manifest) {
  const app = validateManifest(manifest);
  const planned = app.pipeline && ['deploy','update'].includes(value.action);
  exact(value, ['schemaVersion', 'taskId', 'action', 'repository', 'sourceSha', 'applicationId', 'applicationVersion', 'environment', 'configuration', 'previous', ...(previewAction(value.action) || ['repair','recover'].includes(value.action) ? ['context'] : []), ...(planned ? ['executionPlan'] : [])]);
  if (planned) try { validateExecution(app.pipeline,value.executionPlan,value.action); } catch { fail('invalid execution plan'); }
  if (value.schemaVersion !== app.schemaVersion || !identifier(value.taskId) || !Object.hasOwn(app.actions, value.action) ||
      typeof value.repository !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(value.repository) ||
      !sha(value.sourceSha) || !identifier(value.environment)) fail('invalid execution identity');
  if (value.applicationId !== app.id || value.applicationVersion !== app.version) fail('application identity mismatch');
  if (!object(value.configuration) || JSON.stringify(value.configuration).length > 32768) fail('invalid public configuration');
  // 平台没有业务 schema；secret 值不可混入 configuration，由部署配置入口另行约束。
  if (value.action === 'deploy') {
    if (value.previous !== null) fail('deploy requires no previous release');
  } else {
    exact(value.previous, ['sourceSha', 'applicationVersion']);
    if (!sha(value.previous.sourceSha)) fail('invalid previous release');
    const comparison = compareVersions(value.applicationVersion, value.previous.applicationVersion);
    if (['update', 'preview', 'repair'].includes(value.action) && (comparison <= 0 || value.sourceSha === value.previous.sourceSha)) fail('update or repair requires a newer version and different SHA');
    if (['verify', 'destroy-preview'].includes(value.action) && (comparison !== 0 || value.sourceSha !== value.previous.sourceSha)) fail('verify requires the selected deployed release');
  }
  if (previewAction(value.action)) validatePreviewContext(value);
  if (value.action === 'repair') validateRepairContext(value, app, compareVersions);
  if (value.action === 'recover') validateRecovery(value, compareVersions);
  return structuredClone(value);
}

const duration = ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 3600000;
const categories = ['BUILD_FAILURE', 'DEPENDENCY_FAILURE', 'RESOURCE_BUSY', 'LOCK_UNCONFIRMED',
  'PROVIDER_FAILURE', 'WRITE_ROLLED_BACK', 'WRITE_UNCONFIRMED', 'VERIFICATION_FAILURE', 'EXECUTION_UNCONFIRMED'];
const recoveries = ['NEW_BUILD_REQUIRED', 'RECONCILE_REQUIRED', 'RETRY_AFTER_REVIEW', 'MANUAL_REVIEW'];

// Application observations are not authorization to replay a stage or transfer a lock.
function validateDiagnostics({ diagnostics: d, schemaVersion, status, errorCode }) {
  const classification = ['category', 'effects', 'retryable', 'recovery'];
  exact(d, [], ['failedStep', 'providerStatus', 'providerCode', 'durationMs',
    ...(schemaVersion === 3 ? ['stages','runner', ...classification] : [])]);
  const invalid = () => fail('invalid diagnostics');
  if (!Object.keys(d).length) invalid();
  if (Object.hasOwn(d,'runner')) {
    exact(d.runner,['checkoutMs','artifactsMs']);
    if(!duration(d.runner.checkoutMs) || !(d.runner.artifactsMs===null || duration(d.runner.artifactsMs)))invalid();
  }
  if (Object.hasOwn(d, 'failedStep') && !identifier(d.failedStep)) invalid();
  if (Object.hasOwn(d, 'providerStatus') && (!Number.isSafeInteger(d.providerStatus) || d.providerStatus < 100 || d.providerStatus > 599)) invalid();
  if (Object.hasOwn(d, 'providerCode') && !((Number.isSafeInteger(d.providerCode) && d.providerCode >= 0 && d.providerCode <= 999999999) || (typeof d.providerCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(d.providerCode)))) invalid();
  if (Object.hasOwn(d, 'durationMs') && !duration(d.durationMs)) invalid();

  let fault, effects = 'NONE';
  if (Object.hasOwn(d, 'stages')) {
    if (!Array.isArray(d.stages) || !d.stages.length || d.stages.length > 32) invalid();
    const seen = new Set();
    let elapsed = 0;
    for (const row of d.stages) {
      exact(row, ['id', 'status', 'effects', 'durationMs']);
      if (!identifier(row.id) || seen.has(row.id) || !duration(row.durationMs) ||
          !['succeeded', 'failed', 'unknown', 'skipped'].includes(row.status) ||
          !['NONE', 'COMMITTED', 'POSSIBLE'].includes(row.effects)) invalid();
      seen.add(row.id);
      elapsed += row.durationMs;
      if (row.status === 'skipped') {
        if (row.durationMs !== 0 || row.effects !== 'NONE') invalid();
        continue;
      }
      if (fault || (row.effects === 'POSSIBLE' && row.status !== 'unknown')) invalid();
      if (row.effects !== 'NONE') effects = row.effects;
      if (row.status !== 'succeeded') fault = row;
    }
    if (elapsed > (d.durationMs ?? 3600000) || (fault && (status !== fault.status || d.failedStep !== fault.id)) ||
        (!fault && (d.failedStep || ['failed', 'unknown'].includes(status)))) invalid();
  }
  if (!classification.some(key => Object.hasOwn(d, key))) return;
  if (!['failed', 'unknown'].includes(status) || !errorCode || !d.failedStep || !categories.includes(d.category) ||
      !['NONE', 'COMMITTED', 'POSSIBLE'].includes(d.effects) || !recoveries.includes(d.recovery) ||
      typeof d.retryable !== 'boolean' || (fault && effects !== d.effects)) invalid();
  if ((status === 'unknown' || d.effects === 'POSSIBLE') &&
      (status !== 'unknown' || !['RECONCILE_REQUIRED', 'MANUAL_REVIEW'].includes(d.recovery))) invalid();
  if (d.category === 'WRITE_UNCONFIRMED' && d.effects !== 'POSSIBLE') invalid();
  if (d.retryable !== (d.recovery === 'RETRY_AFTER_REVIEW') ||
      (d.retryable && (status !== 'failed' || d.effects !== 'NONE'))) invalid();
}

export function validateResult(value, request) {
  exact(value, ['schemaVersion', 'taskId', 'action', 'sourceSha', 'applicationVersion', 'status', 'checks'], ['errorCode', 'diagnostics', ...(previewAction(request.action) || repairedPreview(request) || repairedCleanup(request) ? ['lifecycle'] : [])]);
  for (const key of ['schemaVersion', 'taskId', 'action', 'sourceSha', 'applicationVersion']) {
    if (value[key] !== request[key]) fail('result identity mismatch');
  }
  if (!['succeeded', 'deployed-unverified', 'failed', 'unknown'].includes(value.status)) fail('invalid result status');
  if (request.action === 'verify' && value.status === 'deployed-unverified') fail('verify cannot return an unverified deployment');
  if (!Array.isArray(value.checks) || value.checks.length > 30 || new Set(value.checks.map(item => item?.id)).size !== value.checks.length) fail('invalid checks');
  for (const check of value.checks) {
    exact(check, ['id', 'passed'], ['durationMs']);
    if (!identifier(check.id) || typeof check.passed !== 'boolean') fail('invalid check');
    if (Object.hasOwn(check, 'durationMs') && !duration(check.durationMs)) fail('invalid check duration');
  }
  if (value.status === 'succeeded' && (!value.checks.length || value.checks.some(check => !check.passed))) fail('success requires passing application checks');
  if (request.executionPlan && ['succeeded','deployed-unverified'].includes(value.status)) {
    for (const id of ['plan-applied','modules-verified']) if (!value.checks.some(c=>c.id===id && c.passed)) fail('pipeline requires module verification');
  }
  if (request.schemaVersion === 3 && request.action === 'update' && ['succeeded', 'deployed-unverified'].includes(value.status)) {
    for (const id of ['backup-created', 'data-preserved']) if (!value.checks.some(check => check.id === id && check.passed)) fail('update requires backup and data preservation checks');
  }
  if (Object.hasOwn(value, 'errorCode') && (typeof value.errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{1,79}$/.test(value.errorCode))) fail('invalid error code');
  if (Object.hasOwn(value, 'diagnostics')) validateDiagnostics(value);
  if (previewAction(request.action)) validatePreviewResult(value, request);
  if (request.action === 'repair') validateRepairResult(value, request);
  if (request.action === 'recover') validateRecoveryResult(value, request);
  return structuredClone(value);
}
