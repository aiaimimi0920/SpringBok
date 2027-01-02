import { exact } from './protocol.mjs';
import { isUuid } from './catalog-contract.mjs';
import { checkVps as need, same, digest } from './vps-contract.mjs';
import { openToken, sealToken } from './connections-crypto.mjs';
import { ensureFailures, initialize, hostRow, hosts, changeHost, unlock } from './ssh-connections.mjs';
import { profiles, checkedFiles } from './ssh-profiles.mjs';
import { boundProfile, readManifest, verifyManifest } from './ssh-manifest.mjs';
import { executeSsh } from './ssh-client.mjs';
import { scheduleSsh } from './ssh-wakeup.mjs';
import { checkRelease, gatewayReleases, verifyRelease } from './ssh-releases.mjs';
import { deploymentIndex, deploymentState, matchesTarget } from './ssh-deployment-index.mjs';
import { declaration, register, registration, selectNginx, checkedCurrent, checkedDiff, checkNginxInspection } from './ssh-nginx.mjs';

const slot = p => `${p.connection}/${p.project}`;
const taskBinding = p => ({ id: p.taskId, provider: 'ssh-bootstrap', target: JSON.stringify(p) });
const active = ['queued', 'running', 'executing'];
const beforeWrite = ['NGINX_CHECK_FAILED','SSH_CONNECT_FAILED','HOST_CHECK_FAILED','INVENTORY_FAILED','CONFIG_CHECK_FAILED','ENV_CHECKSUM_DRIFT',
  'PORT_BIND_FAILED','IMAGE_CHECK_FAILED','IMAGE_PULL_FAILED','ARCH_MISMATCH','API_PROBE_FAILED'];
const afterWrite = ['NGINX_UNCONFIRMED','SETUP_FAILED','COMPOSE_EXIT','COMPOSE_UNCONFIRMED','POSTCHECK_FAILED','API_PROBE_FAILED',
  'CONFIG_CHECK_FAILED','ENV_CHECKSUM_DRIFT','INVENTORY_FAILED','RECEIPT_WRITE_FAILED'];
const allowedCodes = [...beforeWrite,...afterWrite,'PREPARATION_FAILED','SSH_UNCONFIRMED','NGINX_RESTORED'];
const abortable = (plan, code) => !plan.nginx && ['install','update','rollback'].includes(plan.action) && ['COMPOSE_EXIT','POSTCHECK_FAILED'].includes(code);
function rejection(result, resolving = false) {
  exact(result, ['status','code']);
  need(result.status === 'unstarted' && (beforeWrite.includes(result.code) ||
    (resolving && result.code === 'REGISTRY_INSPECT_FAILED')));
  return result.code;
}
const apiAction = action => ['verify-api','rotate-api'].includes(action);
const publicOriginAction = action => action === 'set-public-base-url';
const bodyAction = action => action === 'set-request-body-limits';
export function validPublicOrigin(value) {
  return typeof value === 'string' && value.length <= 261 &&
    /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value);
}
const row = (sql, id) => sql.exec('SELECT * FROM ssh_tasks WHERE id=?', id).toArray()[0];
const busy = sql => sql.exec("SELECT * FROM ssh_tasks WHERE status IN ('queued','running','executing') LIMIT 1").toArray()[0];
function select(sql, env, draft, preview = false, manifest, diff) {
  const managed = Object.hasOwn(draft,'nginx');
  if (draft.action === 'nginx' || manifest?.nginx) need(managed);
  const versioned = Object.hasOwn(draft, 'release');
  const publicOrigin = publicOriginAction(draft.action);
  const body = bodyAction(draft.action);
  const pinned = Object.hasOwn(draft,'artifact');
  exact(draft, ['connection','project','action','image','port','app','taskId', ...(versioned ? ['release'] : []), ...(pinned ? ['artifact'] : []),
    ...(publicOrigin ? ['publicBaseUrl'] : []), ...(body ? ['responsesMiB'] : []), ...(managed ? ['nginx'] : [])]);
  if (body) need(draft.app === 'gateway-standalone' && [50,128].includes(draft.responsesMiB));
  if (publicOrigin) need(draft.app === 'gateway-standalone' && validPublicOrigin(draft.publicBaseUrl));
  const { connection, project, action, image, port, app, taskId } = draft;
  if (pinned) {
    need(!versioned && !manifest && ['install','update'].includes(action));
    checkRelease(draft.artifact);
  }
  if (versioned) {
    need(app === 'gateway-standalone' && ['install','update'].includes(action));
    checkRelease(draft.release);
  }
  need(isUuid(taskId) && typeof project === 'string' && /^sb-[a-z][a-z0-9-]{0,30}$/.test(project));
  need(Number.isInteger(port) && port >= 1024 && port <= 65535 && (versioned && preview ? image === null : digest(image)));
  const host = hostRow(sql, connection), config = profiles(env).find(p => p.id === app);
  need(host.meta.status === 'ready' && config && !row(sql, taskId));
  const key = slot(draft);
  const last = sql.exec('SELECT id,status FROM ssh_tasks WHERE slot=? ORDER BY rowid DESC LIMIT 1', key).toArray()[0];
  need(!last || ![...active, 'unknown'].includes(last.status));
  const head = sql.exec("SELECT plan FROM ssh_tasks WHERE slot=? AND status='healthy' ORDER BY rowid DESC LIMIT 1", key).toArray()[0];
  const prior = head && JSON.parse(head.plan);
  const profile = boundProfile(config, action, manifest, image, prior);
  if (!prior) need(action === 'install');
  else {
    need(port === prior.port && same(profile, prior.profile));
    if (action === 'rollback') need(image !== prior.image && sql.exec(
      "SELECT 1 FROM ssh_tasks WHERE slot=? AND status='healthy' AND json_extract(plan,'$.image')=? LIMIT 1", key, image).toArray().length);
    else if (action === 'update') need(image !== prior.image);
    else if (apiAction(action) || action === 'persist-objects' || publicOrigin || body) need(profile.id === 'gateway-standalone' && image === prior.image);
    else need(['verify','restart','nginx'].includes(action) && image === prior.image);
  }
  const plan = { taskId, connection, revision: host.meta.revision, project, action, image, port, profile,
    ...(manifest ? { manifest } : {}),
    ...(pinned ? { artifact:draft.artifact } : {}),
    ...(versioned ? { release: draft.release } : {}), ...(publicOrigin ? { publicBaseUrl: draft.publicBaseUrl } : {}),
    ...(body ? { responsesMiB: draft.responsesMiB } : {}),
    instance: prior?.instance ?? taskId, previous: prior?.image ?? null, head: prior?.taskId ?? null, latest: last?.id ?? null };
  if (managed) plan.nginx = selectNginx(sql,plan,declaration(draft.nginx),diff);
  return plan;
}
const draftOf = p => ({ connection: p.connection, project: p.project, action: p.action,
  image: p.image, port: p.port, app: p.profile.id, taskId: p.taskId, ...(p.release ? { release:p.release } : {}),
  ...(p.artifact ? { artifact:p.artifact } : {}),
  ...(p.nginx ? { nginx:p.nginx.desired } : {}),
  ...(publicOriginAction(p.action) ? { publicBaseUrl:p.publicBaseUrl } : {}),
  ...(bodyAction(p.action) ? { responsesMiB:p.responsesMiB } : {}) });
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
  const storage = plan.action === 'persist-objects', publicOrigin = publicOriginAction(plan.action);
  const body = bodyAction(plan.action);
  exact(value, ['taskId','instance','image','status', ...(api ? ['apiAuth'] : []), ...(storage ? ['storageReady'] : []),
    ...(publicOrigin ? ['publicBaseUrlReady'] : []), ...(body ? ['responsesMiB'] : []), ...(plan.nginx ? ['nginxHash'] : [])]);
  if (plan.nginx) need(value.nginxHash === plan.nginx.after.hash);
  if (body) need(value.responsesMiB === plan.responsesMiB);
  if (publicOrigin) need(value.publicBaseUrlReady === true);
  if (storage) need(value.storageReady === true);
  if (api) need(value.apiAuth === (plan.action === 'rotate-api' ? 'rotated' : 'verified'));
  need(value.taskId === plan.taskId && value.instance === plan.instance && value.image === plan.image && value.status === 'healthy');
}

export async function sshAction(vault, owner, op, input, execute = executeSsh) {
  const sql = initialize(vault, owner);
  if (op === 'deployment-index') return deploymentIndex(sql,vault.env,input.targets,allowedCodes);
  if (op === 'deployment-state') {
    const state = deploymentState(sql,input,allowedCodes);
    if (!input.reconcile || !['unknown','running','executing'].includes(state.status)) return state;
    need(['install','update','rollback','verify','nginx'].includes(state.action));
    if (state.status !== 'unknown' && Date.now() - state.created <= 900000) return state;
    await sshAction(vault,owner,'reconcile',{ taskId:state.taskId },execute);
    return deploymentState(sql,input,allowedCodes);
  }
  if (op === 'nginx-binding') {
    need(isUuid(input.previousTaskId));
    const prior = JSON.parse(row(sql,input.previousTaskId).plan);
    const plan = select(sql,vault.env,{connection:prior.connection,project:prior.project,app:prior.profile.id,
      port:prior.port,action:'verify',image:prior.image,taskId:crypto.randomUUID()});
    return register(sql,plan,input);
  }
  if (op === 'deployment-version') {
    const { target, releases } = input;
    const { instanceId, previousTaskId, ...binding } = target;
    const host = hostRow(sql,target.connection);
    need(host.meta.status === 'ready');
    if (releases) {
      need(target.app === 'gateway-standalone');
      if (instanceId === null && previousTaskId === null) {
        need(!sql.exec("SELECT 1 FROM ssh_tasks WHERE slot=? AND status='healthy' LIMIT 1",slot(target)).toArray().length);
        return sshAction(vault,owner,'releases',{ head:null },execute);
      }
    }
    need(isUuid(instanceId) && isUuid(previousTaskId));
    const prior = JSON.parse(row(sql,previousTaskId).plan);
    need(matchesTarget(target,prior) && instanceId === prior.instance);
    const draft = { ...binding, action:'verify', image:prior.image, taskId:crypto.randomUUID() };
    const plan = select(sql,vault.env,draft);
    need(plan.head === previousTaskId);
    if (input.nginx) {
      const binding = registration(sql,instanceId);
      need(binding);
      const result = await execute(host.meta,await unlock(vault,owner,host),{mode:'nginx',plan,binding});
      exact(result,['status','current','commit']);
      need(result.status === 'ready' && same(select(sql,vault.env,draft),plan) && same(binding,registration(sql,instanceId)));
      need(typeof result.commit === 'string' && /^[a-f0-9]{40}$/.test(result.commit));
      return {instanceId,previousTaskId,image:prior.image,commit:result.commit,binding,current:checkedCurrent(result.current)};
    }
    if (releases) return sshAction(vault,owner,'releases',{ head:previousTaskId },execute);
    const result = await execute(host.meta,await unlock(vault,owner,host),{ mode:'version',plan });
    need(result.status === 'ready' && same(select(sql,vault.env,draft),plan));
    const { status, ...labels } = result;
    if (Object.keys(labels).length) checkRelease(labels);
    return { instanceId, previousTaskId, image:plan.image, version:labels.tag ?? null,
      sourceCommit:labels.commit ?? null, health:'healthy' };
  }
  if (op === 'list') {
    const tasks = sql.exec(`SELECT plan,status,created,code,resolved FROM ssh_tasks t LEFT JOIN ssh_failures f ON f.task=t.id
      WHERE status='unknown' OR t.rowid IN (SELECT rowid FROM ssh_tasks ORDER BY rowid DESC LIMIT 100) ORDER BY t.rowid DESC`).toArray();
    const instances = [];
    for (const head of sql.exec(`SELECT slot,plan FROM ssh_tasks WHERE rowid IN
      (SELECT MAX(rowid) FROM ssh_tasks WHERE status='healthy' GROUP BY slot)`)) {
      const images = sql.exec(`SELECT DISTINCT json_extract(plan,'$.image') AS image FROM ssh_tasks
        WHERE slot=? AND status='healthy' ORDER BY rowid DESC LIMIT 32`, head.slot).toArray().map(r => r.image);
      const versions = {};
      for (const r of sql.exec(`SELECT json_extract(plan,'$.image') AS image, json_extract(plan,'$.release.tag') AS tag,
        max(rowid) FROM ssh_tasks WHERE slot=? AND status='healthy' AND json_extract(plan,'$.release.tag') IS NOT NULL
        GROUP BY image ORDER BY max(rowid) DESC LIMIT 32`, head.slot)) versions[r.image] = r.tag;
      const current = JSON.parse(head.plan);
      instances.push({ ...current, images, versions, nginxBinding:registration(sql,current.instance) });
    }
    return { hosts: hosts(sql), profiles: profiles(vault.env), instances,
      tasks: tasks.map(({ plan: raw, status, created, code, resolved }) => {
        const plan = JSON.parse(raw);
        need(code === null || allowedCodes.includes(code));
        return { plan, status, created, ...(code ? { code } : {}), ...(resolved ? { resolved } : {}),
          ...(status === 'unknown' && abortable(plan, code) ? { canAbort: true } : {}) };
      }) };
  }
  if (['generate','add','disable','verify','rotate'].includes(op)) return changeHost(vault, owner, sql, op, input, execute);
  if (op === 'releases') {
    exact(input, ['head']);
    const list = () => gatewayReleases(fetch, vault.env.SBA_GITHUB_TOKEN);
    if (input.head === null) return { releases: await list(), current: null };
    need(isUuid(input.head));
    const prior = JSON.parse(row(sql, input.head).plan);
    const draft = { connection:prior.connection, project:prior.project, port:prior.port, image:prior.image,
      app:'gateway-standalone', action:'verify', taskId:crypto.randomUUID() };
    const plan = select(sql, vault.env, draft);
    need(plan.head === input.head);
    const releases = await list();
    need(same(select(sql, vault.env, draft), plan));
    const host = hostRow(sql, plan.connection);
    const result = await execute(host.meta, await unlock(vault, owner, host), { mode:'version', plan });
    need(result.status === 'ready' && same(select(sql, vault.env, draft), plan));
    const current = releases.find(r => r.tag === result.tag && r.commit === result.commit)?.tag ?? null;
    return { releases, current };
  }
  if (op === 'preview' || op === 'deployment-preview') {
    const ref = op === 'deployment-preview' ? input : null;
    if (ref) input = ref.draft;
    else need(!Object.hasOwn(input,'artifact'));
    let manifest;
    if (Object.hasOwn(input,'commit')) {
      const { commit,...draft } = input;
      need(draft.image === null && ['install','update'].includes(draft.action));
      const config = profiles(vault.env).find(p=>p.id === draft.app);
      manifest = await readManifest(config,commit);
      input = { ...draft, image:manifest.image };
    }
    const plan = select(sql, vault.env, input, true, manifest);
    if (ref) {
      need(plan.head === ref.previousTaskId && (plan.head ? plan.instance : null) === ref.instanceId);
      // The confirmation includes the last attempt even when no install succeeded.
      if (plan.latest) need(matchesTarget(input,JSON.parse(row(sql,plan.latest).plan)));
    }
    if (plan.release) {
      try { await verifyRelease(plan.release, fetch, vault.env.SBA_GITHUB_TOKEN); }
      catch { return { errorCode: 'RELEASE_CHECK_FAILED' }; }
      need(same(select(sql, vault.env, input, true), plan));
    }
    const host = hostRow(sql, plan.connection);
    const mode = plan.release ? 'resolve' : 'inspect';
    const result = await execute(host.meta, await unlock(vault, owner, host), { mode, plan });
    if (result.status === 'unstarted') return { errorCode: rejection(result, mode === 'resolve') };
    need(result.status === 'ready' && same(select(sql, vault.env, input, true, manifest), plan));
    const resolved = plan.release ? select(sql, vault.env, { ...input, image: result.image }) : plan;
    if (plan.nginx) Object.assign(resolved.nginx,checkedDiff(plan.nginx,result.nginx,plan.action));
    return resolved;
  }
  if (op === 'submit') {
    const { plan, credentials, expiresAt } = input;
    validateSecrets(plan, credentials);
    const sealed = await sealToken(vault.env.CONNECTIONS_ENCRYPTION_KEY, owner, taskBinding(plan), JSON.stringify(credentials));
    // Arm before accepting. An empty wakeup is safe; never accept after its deadline.
    const priorTask = row(sql, plan.taskId);
    if (priorTask) {
      need(same(JSON.parse(priorTask.plan), plan));
      return { taskId: plan.taskId, status: priorTask.status };
    }
    need(!busy(sql) && Date.now() < expiresAt);
    const due = await scheduleSsh(vault, owner);
    vault.ctx.storage.transactionSync(() => {
      const prior = row(sql, plan.taskId);
      if (prior) { need(same(JSON.parse(prior.plan), plan)); return; }
      const diff = plan.nginx && {before:plan.nginx.before,after:plan.nginx.after};
      need(!busy(sql) && Date.now() < due && Date.now() < expiresAt && same(select(sql, vault.env, draftOf(plan), false, plan.manifest,diff), plan));
      sql.exec('INSERT INTO ssh_tasks VALUES(?,?,?,?,?,?)', plan.taskId, slot(plan), JSON.stringify(plan), 'queued', Date.now(), sealed);
    });
    return { taskId: plan.taskId, status: row(sql, plan.taskId).status };
  }
  exact(input, op === 'abort' ? ['taskId','revision'] : ['taskId']); need(isUuid(input.taskId));
  const task = row(sql, input.taskId), plan = JSON.parse(task.plan);
  if (op === 'cancel') transition(sql, task.id, 'queued', 'cancelled');
  else if (op === 'abort') {
    const host = hostRow(sql, plan.connection);
    const check = () => {
      initialize(vault, owner);
      const latest = sql.exec('SELECT id,status FROM ssh_tasks WHERE slot=? ORDER BY rowid DESC LIMIT 1', slot(plan)).one();
      need(plan.taskId === task.id && latest.id === task.id && latest.status === 'unknown' && !busy(sql));
      need(host.meta.status === 'ready' && input.revision === host.meta.revision && same(host, hostRow(sql, plan.connection)));
      need(abortable(plan, sql.exec('SELECT code FROM ssh_failures WHERE task=? AND resolved IS NULL', task.id).one().code));
    };
    check();
    const proof = await execute(host.meta, await unlock(vault, owner, host), { mode: 'abort', plan });
    exact(proof, ['status','taskId','instance','image','head']);
    need(proof.status === 'baseline' && proof.taskId === task.id && proof.instance === plan.instance &&
      proof.image === plan.previous && proof.head === plan.head);
    vault.ctx.storage.transactionSync(() => {
      check();
      transition(sql, task.id, 'unknown', 'aborted');
      need(sql.exec('UPDATE ssh_failures SET resolved=? WHERE task=? AND resolved IS NULL', Date.now(), task.id).rowsWritten === 1);
    });
  }
  else {
    need(op === 'reconcile');
    if (['executing','running'].includes(task.status) && Date.now() - task.created > 900000) {
      transition(sql, task.id, task.status, task.status === 'running' ? 'rejected' : 'unknown');
    }
    const status = row(sql, task.id).status;
    if (status === 'unknown') {
      const host = hostRow(sql, plan.connection); need(host.meta.status === 'ready');
      const result = await execute(host.meta, await unlock(vault, owner, host), { mode: 'reconcile', plan });
      need(same(host, hostRow(sql, plan.connection)));
      if (result.status === 'restored') restored(vault.ctx.storage,task,plan,result,'unknown');
      else { receipt(plan,result); transition(sql, task.id, 'unknown', 'healthy'); }
    } else need(status === 'rejected');
  }
  return { taskId: task.id, status: row(sql, task.id).status };
}

function restored(storage,task,plan,result,phase) {
  exact(result,['status','instance','taskId','image','nginxHash']);
  need(plan.nginx && result.instance === plan.instance && result.taskId === task.id &&
    result.image === plan.previous && result.nginxHash === plan.nginx.before.hash);
  storage.transactionSync(() => {
    transition(storage.sql,task.id,phase,'restored');
    storage.sql.exec("INSERT OR REPLACE INTO ssh_failures VALUES(?,'NGINX_RESTORED',NULL)",task.id);
  });
}
function failed(storage, task, phase, status, code) {
  const { sql } = storage;
  storage.transactionSync(() => {
    ensureFailures(sql);
    transition(sql, task.id, phase, status);
    sql.exec('INSERT INTO ssh_failures VALUES(?,?,NULL)', task.id, code);
  });
}

// Re-arm before network I/O. Only a bound terminal envelope can prove a pre-write
// failure: an unstarted SSH *read* says nothing about the original dispatch.
async function collect(vault, owner, task, execute) {
  const { storage } = vault.ctx, { sql } = storage;
  const unknown = () => failed(storage, task, 'executing', 'unknown', 'SSH_UNCONFIRMED');
  if (Date.now() - task.created >= 900000) return unknown();
  await scheduleSsh(vault, owner, true);
  let plan, envelope;
  try {
    initialize(vault, owner);
    plan = JSON.parse(task.plan);
    const host = hostRow(sql, plan.connection);
    need(task.id === plan.taskId && task.slot === slot(plan) && host.meta.status === 'ready' && host.meta.revision === plan.revision);
    envelope = await execute(host.meta, await unlock(vault, owner, host), { mode:'collect', plan });
    need(same(host, hostRow(sql, plan.connection)));
  } catch { return; } // A lost read is retried only within the original window.
  if (row(sql, task.id).status !== 'executing' || envelope?.status !== 'finished') return;
  try {
    exact(envelope, ['status','taskId','result']);
    need(envelope.taskId === task.id);
    const { result } = envelope;
    if (result.status === 'restored') return restored(storage,task,plan,result,'executing');
    if (result.status === 'unstarted') return failed(storage, task, 'executing', 'rejected', rejection(result));
    if (result.status === 'unconfirmed') {
      exact(result, ['status','code','taskId','instance','image']);
      need(afterWrite.includes(result.code) && result.taskId === task.id && result.instance === plan.instance && result.image === plan.image);
      return failed(storage, task, 'executing', 'unknown', result.code);
    }
    receipt(plan, result);
  } catch { return unknown(); }
  transition(sql, task.id, 'executing', 'healthy');
}

// Only the queued -> running winner may prepare. Never dispatch from an alarm retry.
export async function runSshJob(vault, execute = executeSsh, fetchFiles = checkedFiles) {
  const storage = vault.ctx.storage, sql = storage.sql;
  const task = busy(sql);
  const owner = sql.exec('SELECT owner FROM connection_owner WHERE id=1').one().owner;
  if (task?.status === 'executing') return collect(vault, owner, task, execute);
  if (task?.status === 'running') {
    if (Date.now() - task.created < 120000) return scheduleSsh(vault, owner, true);
    return failed(storage, task, 'running', 'rejected', 'PREPARATION_FAILED');
  }
  if (task?.status !== 'queued') return;
  transition(sql, task.id, 'queued', 'running');
  let dispatch;
  try {
    initialize(vault, owner);
    const plan = JSON.parse(task.plan), host = hostRow(sql, plan.connection);
    need(Date.now() - task.created < 120000 && task.id === plan.taskId && task.slot === slot(plan) &&
      host.meta.status === 'ready' && host.meta.revision === plan.revision);
    await verifyManifest(profiles(vault.env).find(p => p.id === plan.profile.id), plan);
    const key = await unlock(vault, owner, host);
    const credentials = JSON.parse(await openToken(vault.env.CONNECTIONS_ENCRYPTION_KEY, owner, taskBinding(plan), task.sealed));
    validateSecrets(plan, credentials);
    const files = plan.action === 'install' ? await fetchFiles(plan.profile) : null;
    const inspection = await execute(host.meta, key, { mode: 'inspect', plan });
    if (inspection.status === 'unstarted') return failed(storage, task, 'running', 'rejected', rejection(inspection));
    need(inspection.status === 'ready');
    if (plan.nginx) {
      need(same(registration(sql,plan.instance),plan.nginx.binding));
      checkNginxInspection(plan,inspection);
    }
    const due = await scheduleSsh(vault, owner, true);
    need(Date.now() < due && Date.now() - task.created < 120000 && same(host, hostRow(sql, plan.connection)));
    dispatch = () => execute(host.meta, key, { mode:'dispatch', plan, files, credentials });
  } catch {
    return failed(storage, task, 'running', 'rejected', 'PREPARATION_FAILED');
  }
  transition(sql, task.id, 'running', 'executing');
  await storage.sync();
  let ack;
  try { ack = await dispatch(); } catch { return; } // May already be running. Collect only.
  if (ack?.status === 'unstarted' && ack.code === 'SSH_CONNECT_FAILED' && row(sql, task.id).status === 'executing') {
    failed(storage, task, 'executing', 'rejected', rejection(ack));
  }
}
