const task = value => typeof value === 'string' && /^dc-[a-f0-9]{32}$/.test(value);

// A generic 409, a legacy body or a response for another ticket is not evidence of non-registration.
export function deploymentConflict(status, path, taskId, result) {
  if (status !== 409 || result?.error !== 'account-lane-busy' || !task(taskId) || result.taskId !== taskId) return null;
  const { reservation, blockingTaskIds } = result;
  if (!['/deployments/submit', '/deployments/resume-plan', '/deployments/resume-submit'].includes(path) ||
      !(reservation === 'recorded' || (path === '/deployments/submit' && reservation === 'not-attempted')) ||
      !Array.isArray(blockingTaskIds) || blockingTaskIds.length > 4 || !blockingTaskIds.every(task) ||
      new Set([taskId, ...blockingTaskIds]).size !== blockingTaskIds.length + 1) return null;
  return { taskId, reservation, blockingTaskIds };
}
