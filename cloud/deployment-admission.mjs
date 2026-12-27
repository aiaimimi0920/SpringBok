import { accountStub, connectedTaskId } from './connected-store.mjs';
import { laneCapacity, parallelScope } from './deployment-lanes.mjs';
import { requireSba } from './sba-control.mjs';

// Only the controller knows which side of reserveDeployment a conflict occurred on.
// Never serialize a remote exception or infer reservation state from a generic 409.
export class LaneConflict extends Error {
  constructor(taskId, reservation, blockers = []) {
    super('account-lane-busy');
    this.taskId = connectedTaskId(taskId);
    this.reservation = reservation;
    this.blockingTaskIds = [...new Set(blockers.map(connectedTaskId))].slice(0, laneCapacity);
  }

  response(session) {
    return { error: this.message, taskId: this.taskId, reservation: this.reservation,
      blockingTaskIds: session.automation || session.apiKey ? [] : this.blockingTaskIds };
  }
}

// Read all domains before touching the instance head or claiming even the first account.
// No lock is taken here: another submit can win before the real transactional claim.
export async function checkDeploymentLanes(env, owner, taskId, plan, accountIds, recovery = false) {
  const scope = accountIds.length === 1 ? parallelScope(plan) : null;
  const lanes = await Promise.all(accountIds.map(id =>
    accountStub(env, id).inspectLane(owner, scope, recovery ? taskId : null)));
  const blocked = lanes.filter(lane => lane.available === false);
  if (blocked.length) throw new LaneConflict(taskId, recovery ? 'recorded' : 'not-attempted',
    blocked.flatMap(lane => lane.blockingTaskIds));
  requireSba(lanes.length > 0 && lanes.every(lane => lane.available === true));
}
