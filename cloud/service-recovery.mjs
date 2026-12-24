import { connectedStub, connectedTaskId } from './connected-store.mjs';
import { connectedSbaPolicy, canonicalSba, exactSba, requireSba, sbaDigest, sbaRequest } from './sba-control.mjs';
import { createGithubExecutor } from '../src/sba/github.mjs';
import { validateResult } from '../src/sba/contract.mjs';
import { recoveryModes } from '../src/sba/recovery.mjs';
import { previewInventory, resolveInstanceConnections } from './service-preview.mjs';
import { withPreflight } from './deployment-preflight.mjs';
import { businessCall, frontier } from './engine-adapter.mjs';

const same = (a,b) => canonicalSba(a) === canonicalSba(b);
export const recoveryEnabled = env => env.ENABLE_SERVICE_RECOVERY === 'yes' && !!env.SBA_ENGINE;
export async function recoveryParent(bundle) {
  const { record: { plan, taskId }, job, snapshot, laneReleased } = bundle;
  requireSba(!laneReleased && !plan.previewOf && !plan.verificationOf && !plan.operation?.domainMigration &&
    job?.request.schemaVersion === 3 && ['deploy','update','recover'].includes(job.request.action) &&
    job.permitId && job.runId && ['unknown','failed'].includes(job.status));
  if (job.result) {
    requireSba(job.result.status === job.status);
    validateResult(job.result, job.request);
  } else requireSba(job.status === 'unknown' && snapshot.checkpoints?.events.length);
  return { instanceId: plan.operation?.instanceId ?? taskId, parentTaskId: taskId, parentRunId: job.runId,
    requestDigest: job.requestDigest, resultDigest: await sbaDigest(job.result),
    journalDigest: await sbaDigest(snapshot.checkpoints ?? null), inventoryDigest: await sbaDigest(previewInventory(plan)) };
}


export async function inspectService(env, owner, instanceId, previousTaskId) {
  connectedTaskId(instanceId); connectedTaskId(previousTaskId);
  requireSba(recoveryEnabled(env));
  const bundle = await connectedStub(env, previousTaskId).fullState(owner);
  const { job, record: { plan }, snapshot } = bundle;
  const parent = await recoveryParent(bundle);
  requireSba(parent.instanceId === instanceId && plan.application.manifest.actions.recover);
  const ended = await createGithubExecutor(plan.policy.github,{ token: env.SBA_GITHUB_TOKEN }).runEnded(job.runId,job.request,job.manifest);
  if (!ended) return { report: { state: 'RUNNING', modes: [] } };
  const inventory = previewInventory(plan), events = snapshot.checkpoints?.events.map(row => row.event) ?? [];
  const observation = await businessCall(env,'inspect',{ parent, repository: job.request.repository, sourceSha: job.request.sourceSha,
    environment: job.request.environment, inventory, events, previous: job.request.previous });
  const { stage, completed, modes } = frontier(job, events, observation, inventory.map(row => row.key));
  const evidence = { ...parent, stage, completed, versions: observation.versions, lockDigest: observation.lockDigest,
    evidenceDigest: await sbaDigest({ parent, observation }) };
  return { plan, job, report: { state: modes.length ? 'RECOVERABLE' : 'BLOCKED', modes, evidence,
    disposition: observation.disposition, writer: observation.writer } };
}

export async function recoveryDraft(vault,owner,input) {
  exactSba(input,['action','instanceId','previousTaskId','mode','evidenceDigest']);
  const { instanceId, previousTaskId, mode } = input;
  requireSba(input.action === 'recover' && recoveryModes.includes(mode) && await vault.activeServiceHead(owner,previousTaskId) === instanceId);
  const { plan: old, job, report } = await inspectService(vault.env, owner, instanceId, previousTaskId);
  requireSba(report.modes.includes(mode) && report.evidence.evidenceDigest === input.evidenceDigest);
  let base = old;
  if (mode === 'rollback') {
    const prior = await connectedStub(vault.env,old.operation.previousTaskId).fullState(owner);
    base = prior.record.plan;
    requireSba(!base.previewOf && !base.verificationOf && prior.job.status === 'succeeded' && prior.job.result?.status === 'succeeded' &&
      prior.job.permitId && await sbaDigest(prior.job.result) === old.operation.previousResultDigest &&
      (base.operation?.instanceId ?? prior.record.taskId) === instanceId && base.policy.sourceSha === job.request.previous.sourceSha &&
      base.application.repository === old.application.repository && same(base.configuration,old.configuration) &&
      same(previewInventory(base),previewInventory(old)) && same(base.credentials,old.credentials) && same(base.connections,old.connections) &&
      same(base.applicationSecrets,old.applicationSecrets) && same(base.application.manifest.secrets,old.application.manifest.secrets));
  }
  const connections = resolveInstanceConnections(vault,base);
  requireSba(same(connections,base.connections));
  const candidate = await vault.deploymentDraft(owner,{ action:'application', github:connections.github,
    repository:base.application.repository, sourceSha:base.application.sourceSha });
  requireSba(same(candidate.manifest,base.application.manifest) && same(candidate.declaration,base.application.declaration));
  const application = await withPreflight(vault,owner,connections.github,candidate,base.policy.environment);
  const current = connectedSbaPolicy(vault.env,application.manifest.runtime);
  const policy = { ...base.policy, github:{ ...current.github, applicationRepository:application.repository }, runnerOrigin:current.runnerOrigin };
  const operation = { action:'recover', instanceId, previousTaskId, previousResultDigest:report.evidence.resultDigest,
    previous:{ sourceSha:job.request.sourceSha, applicationVersion:job.request.applicationVersion }, context:{ mode, ...report.evidence } };
  const plan = { ...base, application, policy, operation, digest:null };
  delete plan.supersedes;
  if (plan.credentials) plan.credentials = Object.fromEntries(Object.entries(plan.credentials).map(([k,v]) => [k,v.startsWith('bootstrap:')?'bootstrap-disabled':v]));
  sbaRequest(policy,'dc-'+'0'.repeat(32),application.manifest,operation);
  return { ...plan, digest:await sbaDigest(plan) };
}
