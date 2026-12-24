import { exact } from './protocol.mjs';
import { isUuid } from './catalog-contract.mjs';
import { checkVps as need, same, digest } from './vps-contract.mjs';
import { openToken, sealToken } from './connections-crypto.mjs';
import { initialize, hostRow, hosts, changeHost, unlock } from './ssh-connections.mjs';
import { profiles, checkedFiles } from './ssh-profiles.mjs';
import { executeSsh } from './ssh-client.mjs';

const slot = p => `${p.connection}/${p.project}`;
const taskBinding = p => ({ id: p.taskId, provider: 'ssh-bootstrap', target: JSON.stringify(p) });
const active = ['queued', 'running', 'executing'];
const apiAction = action => ['verify-api','rotate-api'].includes(action);
const row = (sql, id) => sql.exec('SELECT * FROM ssh_tasks WHERE id=?', id).toArray()[0];
const busy = sql => sql.exec("SELECT * FROM ssh_tasks WHERE status IN ('queued','running','executing') LIMIT 1").toArray()[0];
function select(sql, env, draft) {
  exact(draft, ['connection','project','action','image','port','app','taskId']);
  const { connection, project, action, image, port, app, taskId } = draft;
  need(isUuid(taskId) && typeof project === 'string' && /^sb-[a-z][a-z0-9-]{0,30}$/.test(project));
  need(Number.isInteger(port) && port >= 1024 && port <= 65535 && digest(image));
  const host = hostRow(sql, connection), profile = profiles(env).find(p => p.id === app);
  need(host.meta.status === 'ready' && profile && !row(sql, taskId));
  const key = slot(draft);
  const last = sql.exec('SELECT id,status FROM ssh_tasks WHERE slot=? ORDER BY rowid DESC LIMIT 1', key).toArray()[0];
  need(!last || ![...active, 'unknown'].includes(last.status));
  const head = sql.exec("SELECT plan FROM ssh_tasks WHERE slot=? AND status='healthy' ORDER BY rowid DESC LIMIT 1", key).toArray()[0];
  const prior = head && JSON.parse(head.plan);
  if (!prior) need(action === 'install');
  else {
    need(port === prior.port && same(profile, prior.profile));
    if (action === 'rollback') need(image !== prior.image && sql.exec(
      "SELECT 1 FROM ssh_tasks WHERE slot=? AND status='healthy' AND json_extract(plan,'$.image')=? LIMIT 1", key, image).toArray().length);
    else if (action === 'update') need(image !== prior.image);
    else if (apiAction(action)) need(profile.id === 'gateway-standalone' && image === prior.image);
    else need(['verify','restart'].includes(action) && image === prior.image);
  }
  return { taskId, connection, revision: host.meta.revision, project, action, image, port, profile,
    instance: prior?.instance ?? taskId, previous: prior?.image ?? null, head: prior?.taskId ?? null, latest: last?.id ?? null };
}
const draftOf = p => ({ connection: p.connection, project: p.project, action: p.action,
  image: p.image, port: p.port, app: p.profile.id, taskId: p.taskId });
function validateSecrets(plan, credentials) {
  if (plan.profile.id !== 'gateway-standalone' || !['install','rotate-api'].includes(plan.action)) return need(credentials === null);
  exact(credentials, plan.action === 'install' ? ['management','apiKey'] : ['apiKey']);
  need(credentials.management !== credentials.apiKey && Object.values(credentials).every(v =>
    typeof v === 'string' && /^[a-zA-Z0-9_-]{32,128}$/.test(v)));
}
function transition(sql, id, from, to) {
  need(sql.exec('UPDATE ssh_tasks SET status=?,sealed=NULL WHERE id=? AND status=?', to, id, from).rowsWritten === 1);
}
function receipt(plan, value) {
  const api = apiAction(plan.action);
  exact(value, ['taskId','instance','image','status', ...(api ? ['apiAuth'] : [])]);
  if (api) need(value.apiAuth === (plan.action === 'rotate-api' ? 'rotated' : 'verified'));
  need(value.taskId === plan.taskId && value.instance === plan.instance && value.image === plan.image && value.status === 'healthy');
}

export async function sshAction(vault, owner, op, input, execute = executeSsh) {
  const sql = initialize(vault, owner);
  if (op === 'list') {
    const tasks = sql.exec(`SELECT plan,status,created FROM ssh_tasks WHERE status='unknown'
      OR rowid IN (SELECT rowid FROM ssh_tasks ORDER BY rowid DESC LIMIT 100) ORDER BY rowid DESC`).toArray();
    const instances = [];
    for (const head of sql.exec(`SELECT slot,plan FROM ssh_tasks WHERE rowid IN
      (SELECT MAX(rowid) FROM ssh_tasks WHERE status='healthy' GROUP BY slot)`)) {
      const images = sql.exec(`SELECT DISTINCT json_extract(plan,'$.image') AS image FROM ssh_tasks
        WHERE slot=? AND status='healthy' ORDER BY rowid DESC LIMIT 32`, head.slot).toArray().map(r => r.image);
      instances.push({ ...JSON.parse(head.plan), images });
    }
    return { hosts: hosts(sql), profiles: profiles(vault.env), instances,
      tasks: tasks.map(r => ({ ...r, plan: JSON.parse(r.plan) })) };
  }
  if (['generate','add','disable','verify','rotate'].includes(op)) return changeHost(vault, owner, sql, op, input, execute);
  if (op === 'preview') {
    const plan = select(sql, vault.env, input), host = hostRow(sql, plan.connection);
    const result = await execute(host.meta, await unlock(vault, owner, host), { mode: 'inspect', plan });
    need(result.status === 'ready' && same(select(sql, vault.env, input), plan));
    return plan;
  }
  if (op === 'submit') {
    const { plan, credentials, expiresAt } = input;
    validateSecrets(plan, credentials);
    const sealed = await sealToken(vault.env.CONNECTIONS_ENCRYPTION_KEY, owner, taskBinding(plan), JSON.stringify(credentials));
    const added = vault.ctx.storage.transactionSync(() => {
      const prior = row(sql, plan.taskId);
      if (prior) { need(same(JSON.parse(prior.plan), plan)); return false; }
      need(!busy(sql) && Date.now() < expiresAt && same(select(sql, vault.env, draftOf(plan)), plan));
      sql.exec('INSERT INTO ssh_tasks VALUES(?,?,?,?,?,?)', plan.taskId, slot(plan), JSON.stringify(plan), 'queued', Date.now(), sealed);
      return true;
    });
    if (added) await vault.ctx.storage.setAlarm(Date.now() + 1500);
    return { taskId: plan.taskId, status: row(sql, plan.taskId).status };
  }
  exact(input, ['taskId']); need(isUuid(input.taskId));
  const task = row(sql, input.taskId), plan = JSON.parse(task.plan);
  if (op === 'cancel') transition(sql, task.id, 'queued', 'cancelled');
  else {
    need(op === 'reconcile');
    if (['executing','running'].includes(task.status) && Date.now() - task.created > 900000) {
      transition(sql, task.id, task.status, task.status === 'running' ? 'rejected' : 'unknown');
    }
    const status = row(sql, task.id).status;
    if (status === 'unknown') {
      const host = hostRow(sql, plan.connection); need(host.meta.status === 'ready');
      receipt(plan, await execute(host.meta, await unlock(vault, owner, host), { mode: 'reconcile', plan }));
      transition(sql, task.id, 'unknown', 'healthy');
    } else need(status === 'rejected');
  }
  return { taskId: task.id, status: row(sql, task.id).status };
}

// Only the queued -> running winner may prepare. Commit executing before any mutating SSH call.
// An alarm retry cannot repeat a write, even if a previous isolate died mid-command.
export async function runSshJob(vault, execute = executeSsh, fetchFiles = checkedFiles) {
  const storage = vault.ctx.storage, sql = storage.sql;
  const task = busy(sql);
  if (task?.status !== 'queued') return;
  transition(sql, task.id, 'queued', 'running');
  let phase = 'running';
  try {
    const owner = sql.exec('SELECT owner FROM connection_owner WHERE id=1').one().owner;
    initialize(vault, owner);
    const plan = JSON.parse(task.plan), host = hostRow(sql, plan.connection);
    need(Date.now() - task.created < 120000 && task.id === plan.taskId && task.slot === slot(plan) &&
      same(profiles(vault.env).find(p => p.id === plan.profile.id), plan.profile) &&
      host.meta.status === 'ready' && host.meta.revision === plan.revision);
    const key = await unlock(vault, owner, host);
    const credentials = JSON.parse(await openToken(vault.env.CONNECTIONS_ENCRYPTION_KEY, owner, taskBinding(plan), task.sealed));
    validateSecrets(plan, credentials);
    const files = plan.action === 'install' ? await fetchFiles(plan.profile) : null;
    need((await execute(host.meta, key, { mode: 'inspect', plan })).status === 'ready');
    transition(sql, task.id, phase, 'executing'); phase = 'executing';
    await storage.sync();
    const result = await execute(host.meta, key, { mode: 'apply', plan, files, credentials });
    if (result.status === 'unstarted') return transition(sql, task.id, phase, 'rejected');
    receipt(plan, result);
    transition(sql, task.id, phase, 'healthy');
  } catch {
    transition(sql, task.id, phase, phase === 'running' ? 'rejected' : 'unknown');
  }
}
