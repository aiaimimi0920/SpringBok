// Shared by the runner (before forwarding) and the control plane (before storing).
const valid = ok => { if (!ok) throw new Error('SBA_CHECKPOINT_INVALID'); };
const fields = (value, keys) => valid(value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
export const maxCheckpoints = 64;

export function validateCheckpoint(event, prior) {
  fields(event, ['sequence', 'id', 'status', 'effects', 'resources']);
  const { sequence, id, status, effects, resources } = event;
  valid(sequence === prior.length + 1 && sequence <= maxCheckpoints);
  valid(typeof id === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(id));
  valid(['NONE', 'POSSIBLE', 'COMMITTED'].includes(effects));
  valid(Array.isArray(resources) && resources.length <= 8 && (effects === 'NONE' || resources.length > 0));
  const seen = new Set();
  for (const item of resources) {
    fields(item, ['key', 'versionDigest']);
    valid(typeof item.key === 'string' && /^(resource-[a-zA-Z0-9_-]{1,64}|target-\d{1,3})$/.test(item.key) && !seen.has(item.key));
    valid(typeof item.versionDigest === 'string' && /^[a-f0-9]{64}$/.test(item.versionDigest));
    seen.add(item.key);
  }
  const last = prior.at(-1);
  if (status === 'started') {
    valid((!last || last.status === 'succeeded') && !prior.some(row => row.id === id) && effects !== 'COMMITTED');
  } else {
    valid(['succeeded', 'failed', 'unknown'].includes(status) && last?.status === 'started' && last.id === id);
    valid(last.resources.length === resources.length && resources.every((row, i) => row.key === last.resources[i].key));
    valid(last.effects !== 'NONE' || effects === 'NONE');
    valid(effects !== 'POSSIBLE' || status === 'unknown');
    if (last.effects === 'POSSIBLE' && status === 'unknown') valid(effects !== 'NONE');
  }
  return event;
}
