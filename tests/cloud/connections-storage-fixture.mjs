import { ConnectionVault as Vault, instanceQuery } from '../../cloud/connections-store.mjs';
import { sshAction, runSshJob } from '../../cloud/ssh-store.mjs';
import { checkVaultTarget } from '../../cloud/control-recovery.mjs';
import { ConnectedDeployment as ConnectedStore, DeploymentLocks as Locks } from '../../cloud/connected-store.mjs';
export { default, TargetMailbox, OwnerCatalog, NodeMailbox, NodeTelemetry, SbaDeployment } from '../../cloud/worker.mjs';
export class DeploymentLocks extends Locks {
  laneSnapshot(...args) { return JSON.stringify(super.inspectLane(...args)); }
  laneTables() { return this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'deployment_%'").toArray(); }
  claimError(...args) { try { this.claim(...args); return null; } catch (error) { return error.message; } }
  // Deterministically interleave a different writer after a successful read, before the real claim.
  competeAfterInspection(...claim) { this.competitor = claim; }
  inspectLane(...args) {
    const result = super.inspectLane(...args);
    if (result.available && this.competitor) {
      const competitor = this.competitor; this.competitor = null;
      super.claim(...competitor);
    }
    return result;
  }
}
export class ConnectedDeployment extends ConnectedStore {
  async settle(actor, envelope) {
    if (this.env.TEST_FAIL_SETTLE === 'yes') throw new Error('synthetic receipt write failure');
    return super.settle(actor, envelope);
  }
  markUnknown(...args) {
    if (this.env.TEST_FAIL_UNKNOWN === 'yes') throw new Error('synthetic unknown write failure');
    return super.markUnknown(...args);
  }
  expirePermit() {
    const sql=this.ctx.storage.sql,job=JSON.parse(this.rawJob());
    job.permitDeadline=Date.now()-1000;job.submittedAt=job.permitDeadline-900000;
    sql.exec('UPDATE sba_deployment SET state=? WHERE id=1',JSON.stringify(job));
  }
  expireResult() {
    const sql=this.ctx.storage.sql,job=JSON.parse(sql.exec('SELECT state FROM sba_deployment WHERE id=1').one().state);
    const shift=job.resultDeadline-Date.now()+1000;
    for(const key of ['submittedAt','permitDeadline','permitAt','resultDeadline'])job[key]-=shift;
    sql.exec('UPDATE sba_deployment SET state=? WHERE id=1',JSON.stringify(job));
  }
  rawJob() { return this.ctx.storage.sql.exec('SELECT state FROM sba_deployment WHERE id=1').one().state; }
  corruptLateReceipt() { this.ctx.storage.sql.exec("UPDATE connected_late_receipt SET digest='corrupt'"); }
  seedOrphanSba() { this.ctx.storage.sql.exec('CREATE TABLE sba_orphan (id INTEGER PRIMARY KEY)'); }
  async runScheduledAlarm() { const scheduled = await this.ctx.storage.getAlarm(); await this.alarm(); return scheduled; }
  async runAlarmCapturingFailure() { try { await this.alarm(); return null; } catch (error) { return error.message; } }
  async raceInitialization(owner, taskId, plan, record) {
    const pending = this.initialize(owner, taskId, plan);
    this.cancelUninitialized(owner, record);
    try { await pending; return { rejected: false }; }
    catch { return { rejected: true, cancellation: this.cancellation(owner, taskId) }; }
  }
}
export class ConnectionVault extends Vault {
  ssh(owner, op, input) {
    if (this.env.TEST_SSH !== 'yes') return super.ssh(owner, op, input);
    return sshAction(this, owner, op, input, this.simulate.bind(this));
  }
  simulate(host, key, { mode, plan, credentials, files }) {
    if (!!host.iap !== !!key.serviceAccount || key.serviceAccount?.private_key_id === 'b'.repeat(40)) throw new Error('identity');
    if (!key.privateKey || key.passphrase === 'bad' || plan?.project === 'sb-conflict') throw new Error('refused');
    if (mode === 'inspect' && plan.project === 'sb-drift') return { status:'unstarted',code:'ENV_CHECKSUM_DRIFT' };
    const snapshot = version => ({version,contentEncoding:version === 2,hash:'sha256:'+String(version).repeat(64)});
    if (mode === 'nginx') return {status:'ready',current:snapshot(1),commit:'a'.repeat(40)};
    const diff = plan?.nginx ? { nginx:{before:snapshot(1),after:snapshot(plan.nginx.desired.version)} } : {};
    if (['probe','inspect'].includes(mode)) return { status:'ready',...diff };
    if (mode === 'abort') return { status:'baseline', taskId:plan.taskId, instance:plan.instance,
      head:plan.head, image:plan.project === 'sb-wrong' ? plan.image : plan.previous };
    if (mode === 'version') return { status:'ready', tag:'V1.2.0', commit:'a'.repeat(40) };
    if (mode === 'resolve') {
      if (plan.image !== null || !plan.release) throw new Error('ambiguous');
      if (plan.project === 'sb-private') return { status:'unstarted',code:'REGISTRY_INSPECT_FAILED' };
      return { status:'ready', ...diff, image:plan.project === 'sb-malformed' ? 'latest' : 'sha256:'+'5'.repeat(64) };
    }
    if (mode === 'collect') {
      if (credentials !== undefined || files !== undefined) throw new Error('replayed inputs');
      if (plan.project === 'sb-pending') return { status:'pending', taskId:plan.taskId };
      if (plan.project === 'sb-lost') return { status:'unstarted',code:'SSH_CONNECT_FAILED' };
      const result = this.simulate(host, key, { mode:'apply', plan });
      return { status:'finished',taskId: plan.project === 'sb-unbound' ? crypto.randomUUID() : plan.taskId, result };
    }
    if (mode === 'dispatch') {
      if (plan.action === 'rotate-api' && (!credentials?.apiKey || Object.keys(credentials).length !== 1 || files !== null)) throw new Error('payload');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY)');
      this.ctx.storage.sql.exec('INSERT INTO calls VALUES(?)', plan.taskId);
      if (['sb-lost','sb-disconnected'].includes(plan.project)) throw new Error('lost receipt');
      return { status:'pending',taskId:plan.taskId };
    }
    if (mode === 'apply') {
      if (['sb-failed','sb-wrong','sb-injected','sb-timeout'].includes(plan.project) ||
          (plan.project === 'sb-original' && plan.action === 'update')) {
        const code = plan.project === 'sb-injected' ? 'private diagnostic' : plan.project === 'sb-timeout' ? 'COMPOSE_UNCONFIRMED' : 'COMPOSE_EXIT';
        return { status:'unconfirmed',taskId:plan.taskId,instance:plan.instance,image:plan.image,code };
      }
    }
    const result = { status:'healthy', taskId:plan.taskId, instance:plan.instance, image:plan.image };
    if (plan.nginx) {
      result.nginxHash = plan.nginx.after.hash;
      if (plan.project === 'sb-restore') Object.assign(result,{status:'restored',image:plan.previous,nginxHash:plan.nginx.before.hash});
      if (plan.project === 'sb-bad-proof') result.nginxHash = plan.nginx.before.hash;
    }
    if (plan.action === 'verify-api') result.apiAuth = 'verified';
    if (plan.action === 'set-request-body-limits') result.responsesMiB =
      plan.project === 'sb-limits-unknown' && mode === 'apply' ? 50 : plan.responsesMiB;
    if (plan.action === 'set-public-base-url' && !(plan.project === 'sb-origin-unknown' && mode === 'apply')) result.publicBaseUrlReady = true;
    if (plan.action === 'persist-objects' && !(plan.project === 'sb-storage-unknown' && mode === 'apply')) result.storageReady = true;
    if (plan.action === 'rotate-api' && !(plan.project === 'sb-incomplete' && mode === 'apply')) result.apiAuth = 'rotated';
    return result;
  }
  executeQueuedSsh(owner) {
    if (this.env.TEST_SSH !== 'yes') return super.executeQueuedSsh(owner);
    checkVaultTarget(this, owner);
    return runSshJob(this, this.simulate.bind(this), () => ({}));
  }
  async runPush() {
    if (this.env.TEST_SSH !== 'yes') return this.alarm();
    const owner = this.ctx.storage.sql.exec('SELECT owner FROM connection_owner WHERE id=1').one().owner;
    await this.executeQueuedSsh(owner);
    await this.executeQueuedSsh(owner);
  }
  expirePush() { this.ctx.storage.sql.exec("UPDATE ssh_tasks SET created=1 WHERE status='executing'"); }
  dispatchCount() { return this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM calls').one().n; }
  alarmAt() { return this.ctx.storage.getAlarm(); }
  fireAlarm() { return this.alarm(); }
  queueSnapshot() { return this.ctx.storage.sql.exec('SELECT * FROM deployment_queue').toArray(); }
  expireQueue() { this.ctx.storage.sql.exec('UPDATE deployment_queue SET deadline=1'); }
  rawPush() { return ['ssh_hosts','ssh_tasks'].map(table => this.ctx.storage.sql.exec('SELECT * FROM '+table).toArray()); }
  deploymentIndex(owner) {
    if (this.env.TEST_DENY_FULL_TASK_INDEX === 'yes') throw new Error('unexpected full deployment index');
    return super.deploymentIndex(owner);
  }
  mismatchTaskIdentity(task, other) {
    this.ctx.storage.sql.exec("UPDATE connection_deployments SET record=json_set(record,'$.taskId',?) WHERE task=?", other, task);
  }
  patchResource(id, patch) {
    const sql = this.ctx.storage.sql, row = JSON.parse(sql.exec('SELECT metadata FROM resources WHERE id=?', id).one().metadata);
    sql.exec('UPDATE resources SET metadata=? WHERE id=?', JSON.stringify({ ...row, ...patch }), id);
  }
  patchPreparation(taskId, patch) {
    const sql=this.ctx.storage.sql,record=JSON.parse(sql.exec('SELECT record FROM connection_deployments WHERE task=?',taskId).one().record);
    Object.assign(record.preparation,patch);sql.exec('UPDATE connection_deployments SET record=? WHERE task=?',JSON.stringify(record),taskId);
  }
  failNextPreviewDeletionMarker() { this.previewDeletionMarkerFault = true; }
  markPreviewDeleted(owner,instanceId) {
    if (this.previewDeletionMarkerFault) { this.previewDeletionMarkerFault = false; throw new Error('synthetic preview index write failure'); }
    return super.markPreviewDeleted(owner,instanceId);
  }
  inspectStorage() { return this.ctx.storage.sql.exec('SELECT * FROM connections').toArray(); }
  inspectApplicationSecrets() { return { profiles:this.ctx.storage.sql.exec('SELECT * FROM application_secrets').toArray(),tasks:this.ctx.storage.sql.exec('SELECT * FROM application_task_secrets').toArray() }; }
  corruptApplicationTaskSecret(task,name) {
    const sql=this.ctx.storage.sql,row=sql.exec('SELECT sealed FROM application_task_secrets WHERE task=? AND name=?',task,name).one(),sealed=JSON.parse(row.sealed);
    sealed.cipher=(sealed.cipher[0]==='0'?'1':'0')+sealed.cipher.slice(1);
    sql.exec('UPDATE application_task_secrets SET sealed=? WHERE task=? AND name=?',JSON.stringify(sealed),task,name);
  }
  fillResourceCapacity(count) {
    const sql=this.ctx.storage.sql,row=JSON.parse(sql.exec('SELECT metadata FROM resources LIMIT 1').one().metadata);
    while(sql.exec('SELECT COUNT(*) AS n FROM resources').one().n<count){const id=crypto.randomUUID(),copy={...row,id,remoteId:id};sql.exec('INSERT INTO resources VALUES(?,?,?,?,?)',id,row.connectionId,row.kind,id,JSON.stringify(copy));}
  }
  putCapacityRecords(owner, entries) {
    this.ctx.storage.transactionSync(() => {
      this.deploymentGuard(owner);
      for (const [task, record] of entries) this.ctx.storage.sql.exec(
        'INSERT INTO connection_deployments VALUES(?,?) ON CONFLICT(task) DO UPDATE SET record=excluded.record', task, record);
    });
  }
  instanceQueryPlan(id) {
    return this.ctx.storage.sql.exec(`EXPLAIN QUERY PLAN ${instanceQuery}`, id, 1).toArray().map(row => row.detail);
  }
  inspectBudgetTables() { return this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('usage_budget_meta','usage_budgets') ORDER BY name").toArray(); }
  expireListing() { this.ctx.storage.sql.exec("UPDATE resource_lists SET listing=json_set(listing,'$.checkedAt',0)"); }
  expireAdminOverrides() { this.ctx.storage.sql.exec("UPDATE admin_profiles SET metadata=json_set(metadata,'$.expiresAt',1) WHERE json_extract(metadata,'$.kind')='override'"); }
  adminProfileCount() { return this.ctx.storage.sql.exec('SELECT count(*) AS n FROM admin_profiles').one().n; }
  legacyDeploymentIndex() { this.ctx.storage.sql.exec("UPDATE connection_deployments SET record=json_remove(record,'$.service')"); }
  breakStorage(kind) {
    if (kind === 'owner') this.ctx.storage.sql.exec('DELETE FROM connection_owner');
    else if (kind === 'table') this.ctx.storage.sql.exec('DROP TABLE connections');
    else if (kind === 'resources') this.ctx.storage.sql.exec('DROP TABLE resources');
    else if (kind === 'deployment-records') this.ctx.storage.sql.exec('DROP TABLE connection_deployments');
    else if (kind === 'deployment-meta') this.ctx.storage.sql.exec('DROP TABLE connection_deployment_meta');
    else if (kind === 'deployment-marker') this.ctx.storage.sql.exec('DELETE FROM connection_deployment_meta');
    else if (kind === 'budgets') this.ctx.storage.sql.exec('DROP TABLE usage_budgets');
    else if (kind === 'budget-version') {
      this.ctx.storage.sql.exec('DROP TABLE usage_budget_meta');
      this.ctx.storage.sql.exec('CREATE TABLE usage_budget_meta (version INTEGER PRIMARY KEY)');
      this.ctx.storage.sql.exec('INSERT INTO usage_budget_meta VALUES(2)');
    }
    else throw new Error('unsupported fixture');
  }
}
