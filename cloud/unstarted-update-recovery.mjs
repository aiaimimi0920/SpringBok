import { connectedEnabled, connectedState } from './connected-api.mjs';
import { connectedStub, connectedTaskId } from './connected-store.mjs';
import { exactSba, requireSba } from './sba-control.mjs';
import { signSession, sameProof } from './access.mjs';
import { createGithubExecutor } from '../src/sba/github.mjs';
import { serviceSummary } from './service-instance.mjs';

// 这里只判断能否申请重派；实际动作用原计划确定，授权范围和 GitHub 终态在计划、提交时分别核对。
export const canRestartUpdate = (plan, job) => !plan.verificationOf &&
  ['deploy', 'update', 'preview', 'destroy-preview', 'repair'].includes(plan.operation?.action ?? 'deploy') &&
  ['dispatched', 'unknown'].includes(job?.status) && Number.isSafeInteger(job.runId) && job.runId > 0 &&
  (job.permitId ?? null) === null && job.permitAt === null && job.result === null;

export async function restartUpdateRequest(env, vault, session, action, input) {
  requireSba(connectedEnabled(env));
  exactSba(input, action === 'restart-plan' ? ['taskId'] : ['taskId', 'runId', 'digest', 'expiresAt', 'confirmation']);
  connectedTaskId(input.taskId);
  const instanceId = await vault.activeServiceHead(session.actor, input.taskId);
  const stub = connectedStub(env, input.taskId);
  const { record: { plan }, job, attempts } = await stub.fullState(session.actor);
  requireSba((plan.operation?.instanceId ?? input.taskId) === instanceId);
  if (session.apiKey) requireSba(['deploy', 'update'].includes(plan.operation?.action ?? 'deploy'));
  requireSba(canRestartUpdate(plan, job) && job.permitId === null);
  requireSba(attempts.length < 3);
  const executor = createGithubExecutor(plan.policy.github, { token: env.SBA_GITHUB_TOKEN });
  // 每次确认重新向 GitHub 核对精确 attempt=1 的终态，不能信任浏览器提交的证明。
  const proof = await executor.inspectUnstartedRun(job.runId, job.request, job.manifest);
  if (action === 'restart-plan') {
    const expiresAt = Date.now() + 120000;
    return { taskId: input.taskId, runId: job.runId, digest: job.requestDigest, expiresAt,
      confirmation: await signSession(session, 'update-restart', [input.taskId, job.runId, job.requestDigest, expiresAt]), instance: serviceSummary(input.taskId, plan) };
  }
  requireSba(input.runId === job.runId && input.digest === job.requestDigest && Number.isSafeInteger(input.expiresAt) &&
    input.expiresAt > Date.now() && input.expiresAt <= Date.now() + 120000 &&
    sameProof(input.confirmation, await signSession(session, 'update-restart', [input.taskId, input.runId, input.digest, input.expiresAt])));
  const next = await stub.restartUnstarted(session.actor, proof);
  requireSba(next);
  const outcome = await executor.dispatch(next.request, next.manifest);
  await stub.attachRun(session.actor, input.taskId, outcome);
  return connectedState(env, session.actor, input.taskId);
}
