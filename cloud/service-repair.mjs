import { connectedStub, connectedTaskId } from './connected-store.mjs';
import { serviceEntries } from './service-instance.mjs';
import { exactSba, requireSba, canonicalSba, sbaDigest, sbaRequest, connectedSbaPolicy } from './sba-control.mjs';
import { recoverSbaReceipt } from '../src/sba/artifact.mjs';
import { createGithubExecutor } from '../src/sba/github.mjs';
import { compareVersions, validateResult } from '../src/sba/contract.mjs';
import { configureApplicationSecrets } from './application-secrets.mjs';
import { repairActions, repairPreviewContext, repairPreviewBaseline } from '../src/sba/repair.mjs';
import { repairCleanupContext, cleanupRepairable } from '../src/sba/cleanup-repair.mjs';
import { partialCleanupRepairable, repairCleanupProgress } from '../src/sba/cleanup-progress.mjs';
import { resolveInstanceConnections } from './service-preview.mjs';
import { withPreflight } from './deployment-preflight.mjs';

export const repairEnabled = env => env.ENABLE_SERVICE_REPAIR === 'yes';
export const repairableJob = (plan, job) => !plan.verificationOf &&
  (plan.previewOf ? (!!repairPreviewContext(job?.request ?? {}) || cleanupRepairable(job) || partialCleanupRepairable(job)) : ['deploy', 'update', 'repair'].includes(job?.request.action)) && ['unknown', 'failed'].includes(job?.status) &&
  job.result?.status === job.status && typeof job.result.errorCode === 'string' && !!job.permitId && Number.isSafeInteger(job.runId);

export async function serviceRepairDraft(vault, owner, input) {
  exactSba(input, ['action', 'instanceId', 'previousTaskId', 'sourceSha', 'repairId']);
  requireSba(repairEnabled(vault.env) && input.action === 'repair');
  connectedTaskId(input.instanceId); connectedTaskId(input.previousTaskId);
  const entries = serviceEntries(await vault.deploymentIndex(owner), input.instanceId);
  requireSba(entries.length && entries[0].taskId === input.previousTaskId);
  const parent = connectedStub(vault.env, input.previousTaskId), { plan: old } = await parent.bootstrap(owner), job = await parent.inspect(owner);
  requireSba((old.operation?.instanceId ?? input.previousTaskId) === input.instanceId && repairableJob(old, job));
  // 优先重新读取固定 artifact；若任务早已在 DO 验签落库而 GitHub 产物已超保留期过期，
  // 仍须向 GitHub 核对精确首轮 run 身份与已完成状态，绝不接受未完成或篡改记录。
  validateResult(job.result, job.request);
  try {
    const proof = await recoverSbaReceipt(old.policy.github, job, { token: vault.env.SBA_GITHUB_TOKEN });
    requireSba(proof.status === 'verified-receipt' && canonicalSba(proof.envelope.result) === canonicalSba(job.result));
  } catch (error) {
    if (error?.message !== 'SBA_GITHUB_ARTIFACT_UNAVAILABLE') throw error;
    await createGithubExecutor(old.policy.github, { token: vault.env.SBA_GITHUB_TOKEN }).verifyCompletedRun(job.runId, job.request, job.manifest);
  }
  const connections = resolveInstanceConnections(vault, old);
  const candidate = await vault.deploymentDraft(owner, { action: 'application', github: connections.github,
    repository: old.application.repository, sourceSha: input.sourceSha });
  const application = await withPreflight(vault, owner, connections.github, candidate, old.policy.environment);
  requireSba(application.manifest.schemaVersion === 3 && application.manifest.id === old.application.manifest.id &&
    application.repository === old.application.repository && compareVersions(application.manifest.version, job.request.applicationVersion) > 0 &&
    input.sourceSha !== job.request.sourceSha && canonicalSba(application.declaration) === canonicalSba(old.application.declaration));
  const repair = application.manifest.repairs?.find(row => row.id === input.repairId);
  requireSba(repair && repair.fromErrorCodes.includes(job.result.errorCode) && repairActions(repair).includes(job.request.action));
  const cleanup = repairCleanupContext(job.request);
  requireSba(!!cleanup === repairActions(repair).includes('destroy-preview'));
  const cleanupProgress = cleanup ? repairCleanupProgress(job) : null;
  requireSba(!cleanupProgress || repair.resumeCleanup === true);
  const context = { repairId: repair.id, parentTaskId: input.previousTaskId, parentRunId: job.runId,
    requestDigest: job.requestDigest, resultDigest: await sbaDigest(job.result), errorCode: job.result.errorCode,
    ...(cleanup ? { cleanup: structuredClone(cleanup), ...(cleanupProgress ? { cleanupProgress } : {}) } : old.previewOf ? { preview: structuredClone(repairPreviewContext(job.request)),
      previewBaseline: structuredClone(repairPreviewBaseline(job.request)) } : {}) };
  const operation = { action: 'repair', instanceId: input.instanceId, previousTaskId: input.previousTaskId,
    previous: { sourceSha: job.request.sourceSha, applicationVersion: job.request.applicationVersion }, previousResultDigest: context.resultDigest, context };
  if (old.previewOf) requireSba((cleanup ? context.cleanup.context : context.previewBaseline).instanceId === input.instanceId);
  requireSba(canonicalSba(application.manifest.runtime) === canonicalSba(old.application.manifest.runtime));
  const base = connectedSbaPolicy(vault.env, application.manifest.runtime), credentials = {};
  // Resolve only the parent's original active profile; repair input cannot
  // replace it or introduce undeclared application-secret aliases.
  const applicationCredentials = {};
  configureApplicationSecrets(vault, owner, { instance: true }, application, applicationCredentials, old);
  for (const name of application.manifest.secrets) {
    const mapping = old.credentials?.[name] ?? (name === 'CLOUDFLARE_API_TOKEN' ? 'cloudflare' : null);
    if (!repair.secretNames.includes(name)) credentials[name] = 'repair-disabled';
    else {
      requireSba(typeof mapping === 'string' && !mapping.startsWith('bootstrap'));
      requireSba(mapping.startsWith('application:') ? applicationCredentials[name] === mapping : !!connections[mapping]);
      credentials[name] = mapping;
    }
  }
  for (const reference of Object.values(connections)) vault.activeConnection(reference.id, reference.revision);
  const policy = { ...old.policy, sourceSha: input.sourceSha, secretNames: application.manifest.secrets,
    github: { ...base.github, applicationRepository: old.application.repository } };
  const plan = { ...old, connections, application, policy, operation, credentials };
  delete plan.supersedes;
  sbaRequest(policy, 'dc-' + '0'.repeat(32), application.manifest, operation);
  return { ...plan, digest: await sbaDigest({ ...plan, digest: null }) };
}
