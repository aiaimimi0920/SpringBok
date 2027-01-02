import { hosts } from './ssh-connections.mjs';
import { profiles } from './ssh-profiles.mjs';
import { isUuid } from './catalog-contract.mjs';
import { checkVps as need, digest } from './vps-contract.mjs';
import { checkRelease } from './ssh-releases.mjs';
import { registration } from './ssh-nginx.mjs';

const slot = t => `${t.connection}/${t.project}`;
export const matchesTarget = (target, plan) => target.connection === plan.connection && target.project === plan.project &&
  target.app === plan.profile.id && target.port === plan.port;

// Metadata belongs to the image, not the last verify, rollback or configuration task.
function version(sql, plan) {
  const { image } = plan;
  need(digest(image));
  const row = sql.exec(`SELECT plan FROM ssh_tasks WHERE slot=? AND status='healthy'
    AND json_extract(plan,'$.image')=? AND json_extract(plan,'$.instance')=?
    AND json_extract(plan,'$.action') IN ('install','update') ORDER BY rowid DESC LIMIT 1`,
    slot(plan),image,plan.instance).toArray()[0];
  const source = plan.release || plan.artifact || plan.manifest ? plan : row && JSON.parse(row.plan);
  const release = source?.release ?? source?.artifact;
  if (release) checkRelease(release);
  const sourceCommit = release?.commit ?? source?.manifest?.imageCommit ?? source?.manifest?.commit ?? null;
  need(sourceCommit === null || (typeof sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(sourceCommit)));
  return { image, version:release?.tag ?? null, sourceCommit };
}

function summary(sql, row, plan, allowedCodes) {
  need(row.id === plan.taskId && row.slot === slot(plan) && isUuid(plan.instance) && isUuid(row.id) &&
    (plan.head === null || isUuid(plan.head)) && (row.code === null || allowedCodes.includes(row.code)));
  return { taskId:row.id, instanceId:plan.instance, previousTaskId:plan.head, action:plan.action,
    status:row.status, health:row.status === 'healthy' ? 'healthy' : 'unknown', created:row.created,
    ...(plan.nginx ? {nginx:{ ...plan.nginx.desired,hash:plan.nginx.after.hash,
      effectiveHash:row.status === 'healthy' ? plan.nginx.after.hash : row.status === 'restored' ? plan.nginx.before.hash : null }} : {}),
    ...version(sql,plan), ...(row.code && !row.resolved && row.status !== 'healthy' ? { code:row.code } : {}) };
}
const selectTask = `SELECT t.id,t.slot,t.plan,t.status,t.created,f.code,f.resolved FROM ssh_tasks t
  LEFT JOIN ssh_failures f ON f.task=t.id`;

export function deploymentState(sql, { targets, ref }, allowedCodes) {
  need(isUuid(ref.taskId) && isUuid(ref.instanceId) && (ref.previousTaskId === null || isUuid(ref.previousTaskId)));
  const row = sql.exec(`${selectTask} WHERE t.id=?`,ref.taskId).one();
  const plan = JSON.parse(row.plan);
  need(plan.instance === ref.instanceId && plan.head === ref.previousTaskId && targets.some(t => matchesTarget(t,plan)));
  return summary(sql,row,plan,allowedCodes);
}

export function deploymentIndex(sql, env, targets, allowedCodes) {
  const connections = hosts(sql).filter(h => targets.some(t => t.connection === h.id))
    .map(h => ({ connection:h.id, status:h.status, revision:h.revision, transport:h.iap ? 'iap' : 'direct' }));
  const apps = profiles(env), services = [];
  for (const target of targets) {
    if (!connections.some(c => c.connection === target.connection)) continue;
    const profile = apps.find(p => p.id === target.app);
    const key = slot(target);
    const latest = sql.exec(`${selectTask} WHERE slot=? ORDER BY t.rowid DESC LIMIT 1`,key).toArray()[0];
    const head = sql.exec(`${selectTask} WHERE slot=? AND status='healthy' ORDER BY t.rowid DESC LIMIT 1`,key).toArray()[0];
    const current = head && JSON.parse(head.plan), last = latest && JSON.parse(latest.plan);
    if (current && !matchesTarget(target,current)) continue;
    const images = current ? sql.exec(`SELECT DISTINCT json_extract(plan,'$.image') AS image FROM ssh_tasks
      WHERE slot=? AND status='healthy' AND json_extract(plan,'$.instance')=? ORDER BY rowid DESC LIMIT 32`,
      key,current.instance).toArray().map(r => r.image) : [];
    need(images.every(digest));
    const latestTask = last && matchesTarget(target,last) ? summary(sql,latest,last,allowedCodes) : null;
    services.push({ ...target, repository:profile?.repository ?? null,
      ...(current && registration(sql,current.instance) ? {nginx:true} : {}),
      source:profile?.source ?? null, instanceId:current?.instance ?? null, previousTaskId:current?.taskId ?? null,
      current:current ? summary(sql,head,current,allowedCodes) : null, images, latest:latestTask,
      status:latestTask?.status ?? null, health:latestTask?.health ?? 'unknown' });
  }
  return { channel:'ssh-compose', connections, services };
}
