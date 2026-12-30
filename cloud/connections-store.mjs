import { DurableObject } from 'cloudflare:workers';
import { sshAction, runSshJob } from './ssh-store.mjs';
import { armSsh, fireSshTimer, forwardLegacySsh } from './ssh-wakeup.mjs';
import { checkVaultTarget, vaultIndex } from './control-recovery.mjs';
import { enqueue, queueRows, cancelQueue, consumeQueue, runQueue } from './deployment-queue.mjs';
import { beginPreparationRecovery, inspectPreparationRecovery } from './preparation-recovery.mjs';
import { connectionInput, connectionMetadata, ownerId, validVaultKey } from './connections-contract.mjs';
import { connectionDigest, sealToken, openToken } from './connections-crypto.mjs';
import { verifyConnection } from './connections-provider.mjs';
import { checkConnections } from './deployment-health.mjs';
import { resourceInput, discoverResources } from './resources.mjs';
import { resourceCapacity } from './resource-capacity.mjs';
import { deploymentInput, deploymentConfiguration, connectionReference, deploymentAccountIds } from './deployment-contract.mjs';
import { sbaPolicy, connectedSbaPolicy, sbaDigest, requireSba, requirePlan, sbaRequest } from './sba-control.mjs';
import { applicationRepository, readApplication, serviceCatalog } from './service-catalog.mjs';
import { serviceSummary, serviceId, updateOperation } from './service-instance.mjs';
import { connectedTaskId } from './connected-store.mjs';
import { connectBrand, inventory, useRepository } from './brand-resources.mjs';
import { usageOperation, saveResourceBudget } from './resource-budgets.mjs';
import { importInput, importedId, inspectImported, sameImport } from './service-import.mjs';
import { automaticDraft, provisionDeployment } from './deployment-provisioning.mjs';
import { servicePreviewDraft, continuesInstance, createsResources } from './service-preview.mjs';
import { serviceRepairDraft } from './service-repair.mjs';
import { recoveryDraft } from './service-recovery.mjs';
import { withPreflight, ensurePreflight } from './deployment-preflight.mjs';
import { modulePlan } from './module-plan.mjs';
import { deletionPlan, deleteService, deletionRecord, reconcileDeletion, assertNotDeleting } from './service-deletion.mjs';
import { adminProfiles, saveAdminProfile, reserveBootstrap, bootstrapCredential } from './admin-profiles.mjs';
import { cancellationIdentity, cancellationRecord, sameCancellation } from './deployment-cancellation.mjs';
import { applicationSecretProfiles, saveApplicationSecrets, reserveApplicationSecrets, applicationCredential } from './application-secrets.mjs';
import { retirementIndex, retirementRecord, retirementPlan, retireService, assertNotRetired } from './service-retirement.mjs';
import { serviceObservation, observationPlan, recordObservation } from './service-observation.mjs';
import { supersessionInput, checkSupersession, finishSupersession } from './update-supersession.mjs';

// Legacy rows use their task ID. Invalid JSON gets a separate indexed sentinel, never an
// apparent absence: the index can be built over old data without bypassing corruption checks.
const instanceKey = "CASE WHEN json_valid(record) THEN COALESCE(json_extract(record,'$.service.id'),task) END";
export const instanceQuery = `SELECT task,record FROM connection_deployments
  WHERE ${instanceKey}=? ORDER BY rowid DESC LIMIT ?`;
function instanceRecords(sql, instanceId, headOnly = false) {
  connectedTaskId(instanceId);
  requireSba(!sql.exec(`SELECT 1 FROM connection_deployments WHERE ${instanceKey} IS NULL LIMIT 1`).toArray().length);
  const rows = sql.exec(instanceQuery, instanceId, headOnly ? 1 : -1);
  return Array.from(rows, ({ task, record }) => {
    const entry = JSON.parse(record);
    requireSba(connectedTaskId(task) === entry?.taskId && serviceId(entry) === instanceId);
    requireSba(entry.service == null || entry.service.id === instanceId);
    return entry;
  });
}

export class ConnectionVault extends DurableObject {
  ssh(owner, operation, input) { return sshAction(this, owner, operation, input); }
  armSsh(owner, collecting) { return armSsh(this, owner, collecting); }
  confirmOwner(owner) { return checkVaultTarget(this, owner); }
  recoveryIndex(owner) { return vaultIndex(this, owner); }
  executeQueuedSsh(owner) { checkVaultTarget(this, owner); return runSshJob(this); }
  async alarm() { await (fireSshTimer(this) ?? Promise.all([runQueue(this), forwardLegacySsh(this)])); }
  enqueue(owner, intent) { return enqueue(this, owner, intent); }
  queueRows(owner) { return queueRows(this, owner); }
  cancelQueue(owner, taskId) { return cancelQueue(this, owner, taskId); }
  observationPlan(owner, input) { return observationPlan(this, owner, input); }
  recordObservation(owner, input) { return recordObservation(this, owner, input); }
  retirementIndex(owner) { return retirementIndex(this, owner); }
  retirementRecord(owner, instanceId) { return retirementRecord(this, owner, instanceId); }
  retirementPlan(owner, input) { return retirementPlan(this, owner, input); }
  retireService(owner, input) { return retireService(this, owner, input); }
  deletionPlan(owner, input) { return deletionPlan(this, owner, input); }
  deleteService(owner, input) { return deleteService(this, owner, input); }
  reconcileDeletion(owner, input) { return reconcileDeletion(this, owner, input); }
  deletionRecord(owner, instanceId) { return deletionRecord(this, owner, instanceId); }
  constructor(ctx, env) { super(ctx, env); this.env = env; }
  guard(owner) {
    ownerId(owner);
    if (this.env.ENABLE_CONNECTIONS !== 'yes' || !validVaultKey(this.env.CONNECTIONS_ENCRYPTION_KEY)) throw new Error('vault disabled');
    const sql = this.ctx.storage.sql;
    const tables = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('connection_owner','connections')").toArray();
    if (tables.length === 0) {
      sql.exec('CREATE TABLE connection_owner (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL)');
      sql.exec('CREATE TABLE connections (id TEXT PRIMARY KEY, metadata TEXT NOT NULL, sealed TEXT NOT NULL, digest TEXT NOT NULL)');
      sql.exec('INSERT INTO connection_owner(id,owner) VALUES(1,?)', owner);
    }
    const rows = sql.exec('SELECT owner FROM connection_owner WHERE id=1').toArray();
    if (rows.length !== 1 || rows[0].owner !== owner) throw new Error('owner mismatch');
    // 不在已有 owner 下重建丢失的表。
    sql.exec('SELECT id FROM connections LIMIT 1').toArray();
  }
  row(id) { return this.ctx.storage.sql.exec('SELECT * FROM connections WHERE id=?', id).toArray()[0]; }
  resourceGuard(owner) {
    this.guard(owner);
    const sql = this.ctx.storage.sql, tables = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('resource_meta','resource_lists','resources')").toArray();
    if (tables.length === 0) {
      sql.exec('CREATE TABLE resource_meta (version INTEGER PRIMARY KEY CHECK(version=1))'); sql.exec('INSERT INTO resource_meta VALUES(1)');
      sql.exec('CREATE TABLE resource_lists (connection TEXT NOT NULL, kind TEXT NOT NULL, listing TEXT NOT NULL, PRIMARY KEY(connection,kind))');
      sql.exec('CREATE TABLE resources (id TEXT PRIMARY KEY, connection TEXT NOT NULL, kind TEXT NOT NULL, remote_id TEXT NOT NULL, metadata TEXT NOT NULL, UNIQUE(connection,kind,remote_id))');
    } else if (tables.length !== 3 || sql.exec('SELECT version FROM resource_meta').toArray().length !== 1) throw new Error('resource storage damaged');
  }
  activeConnection(id, revision = null) {
    const stored = this.row(id); if (!stored) throw new Error('missing connection');
    const row = JSON.parse(stored.metadata);
    if (row.state !== 'verified' || (revision !== null && row.revision !== revision)) throw new Error('connection unavailable');
    if (row.parentId) this.activeConnection(row.parentId,row.parentRevision);
    return { row, sealed: stored.sealed };
  }
  resourceSnapshot(owner) {
    return this.ctx.storage.transactionSync(() => {
      this.resourceGuard(owner);
      return { adminProfiles: adminProfiles(this, owner), applicationSecretProfiles: applicationSecretProfiles(this, owner), resources: this.ctx.storage.sql.exec('SELECT metadata FROM resources ORDER BY id').toArray().map(({metadata}) => {
        const resource = JSON.parse(metadata), connection = JSON.parse(this.row(resource.connectionId).metadata);
        return { ...resource, available: connection.state === 'verified' && connection.revision === resource.connectionRevision };
      }) };
    });
  }
  async resourceOperation(owner, raw) {
    if (['application-secrets','disable-application-secrets'].includes(raw?.action)) return saveApplicationSecrets(this,owner,raw);
    if (['admin-profile','admin-override'].includes(raw?.action)) return saveAdminProfile(this,owner,raw);
    if(raw?.action === 'inventory') return inventory(this,owner,raw);
    if(raw?.action === 'usage') return usageOperation(this,owner,raw);
    if(raw?.action === 'budget') return saveResourceBudget(this,owner,raw);
    const input = resourceInput(raw); this.ctx.storage.transactionSync(() => this.resourceGuard(owner));
    const { row, sealed } = this.activeConnection(input.connectionId);
    if (row.provider !== 'cloudflare') throw new Error('Cloudflare required');
    if (input.action === 'discover') {
      const pending = JSON.stringify({ operation: crypto.randomUUID() });
      this.ctx.storage.sql.exec('INSERT INTO resource_lists VALUES(?,?,?) ON CONFLICT(connection,kind) DO UPDATE SET listing=excluded.listing',row.id,input.kind,pending);
      const result = await discoverResources(row.target, await openToken(this.env.CONNECTIONS_ENCRYPTION_KEY, owner, row, sealed), input.kind,input.cursor);
      return this.ctx.storage.transactionSync(() => {
        this.activeConnection(row.id,row.revision);
        if (this.ctx.storage.sql.exec('SELECT listing FROM resource_lists WHERE connection=? AND kind=?',row.id,input.kind).one().listing !== pending) throw new Error('superseded discovery');
        const listing = { id: crypto.randomUUID(), connectionId: row.id, connectionRevision: row.revision, accountId: row.target, kind: input.kind, checkedAt: Date.now(), ...result };
        this.ctx.storage.sql.exec('UPDATE resource_lists SET listing=? WHERE connection=? AND kind=?',JSON.stringify(listing),row.id,input.kind);
        return listing;
      });
    }
    return this.ctx.storage.transactionSync(() => {
      this.activeConnection(row.id,row.revision);
      const saved = this.ctx.storage.sql.exec('SELECT listing FROM resource_lists WHERE connection=? AND kind=?',row.id,input.kind).toArray()[0];
      const listing = saved && JSON.parse(saved.listing);
      if (!listing || listing.id !== input.listingId || listing.connectionRevision !== row.revision || Date.now() - listing.checkedAt > 300000) throw new Error('listing expired');
      const item = listing.items.find(r => r.id === input.resourceId); if (!item) throw new Error('resource not listed');
      const prior = this.ctx.storage.sql.exec('SELECT metadata FROM resources WHERE connection=? AND kind=? AND remote_id=?',row.id,input.kind,item.id).toArray()[0];
      if (!prior && this.resourceCapacity() >= 128) throw new Error('resource capacity');
      const old = prior && JSON.parse(prior.metadata), resource = { id: old?.id ?? crypto.randomUUID(), revision: (old?.revision ?? 0) + 1,
        connectionId: row.id, connectionRevision: row.revision, accountId: row.target, kind: input.kind, remoteId: item.id, name: item.name, checkedAt: listing.checkedAt };
      if (old?.checkedAt === listing.checkedAt && old.connectionRevision === row.revision) return { resource: old };
      this.ctx.storage.sql.exec('INSERT INTO resources VALUES(?,?,?,?,?) ON CONFLICT(connection,kind,remote_id) DO UPDATE SET metadata=excluded.metadata',resource.id,row.id,input.kind,item.id,JSON.stringify(resource));
      return { resource };
    });
  }
  snapshot(owner) {
    return this.ctx.storage.transactionSync(() => {
      this.guard(owner);
      return { connections: this.ctx.storage.sql.exec('SELECT metadata FROM connections ORDER BY id').toArray().map(r => {
        const row=JSON.parse(r.metadata), metadata=connectionMetadata(row);
        if(row.parentId){try{this.activeConnection(row.id,row.revision);metadata.deploymentAvailable=true;}catch{metadata.deploymentAvailable=false;}}
        return metadata;
      }), deploymentIntegration: false };
    });
  }
  // 仅供 Worker 内部受认证路径调用；不在任何 HTTP 响应中返回凭据。
  serviceCatalog(owner, kind, input) { return serviceCatalog(this, owner, kind, input); }
  async importDraft(owner, raw) {
    const input = importInput(raw); this.ctx.storage.transactionSync(() => this.guard(owner));
    const github = this.activeConnection(input.github.id, input.github.revision), cloudflare = this.activeConnection(input.cloudflare.id, input.cloudflare.revision);
    requireSba(github.row.provider === 'github' && cloudflare.row.provider === 'cloudflare');
    const application = await readApplication(this.env, applicationRepository(github.row, input.repository), input.sourceSha,
      await openToken(this.env.CONNECTIONS_ENCRYPTION_KEY, owner, github.row, github.sealed));
    const candidate = await inspectImported(owner, application, cloudflare.row.target,
      await openToken(this.env.CONNECTIONS_ENCRYPTION_KEY, owner, cloudflare.row, cloudflare.sealed), input.components,
      { github: input.github, cloudflare: input.cloudflare });
    this.activeConnection(github.row.id, github.row.revision); this.activeConnection(cloudflare.row.id, cloudflare.row.revision);
    assertNotDeleting(this, owner, candidate.id);
    return candidate;
  }
  importGuard(owner) {
    this.guard(owner); const sql = this.ctx.storage.sql;
    const tables = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('service_import_meta','service_imports')").toArray();
    if (!tables.length) { sql.exec('CREATE TABLE service_import_meta (version INTEGER PRIMARY KEY CHECK(version=1))'); sql.exec('INSERT INTO service_import_meta VALUES(1)'); sql.exec('CREATE TABLE service_imports (id TEXT PRIMARY KEY, record TEXT NOT NULL)'); }
    else { const versions = sql.exec('SELECT version FROM service_import_meta').toArray(); requireSba(tables.length === 2 && versions.length === 1 && versions[0].version === 1); }
  }
  importedIndex(owner) { return this.ctx.storage.transactionSync(() => { this.importGuard(owner); return this.ctx.storage.sql.exec('SELECT record FROM service_imports ORDER BY rowid DESC').toArray().map(row => JSON.parse(row.record)); }); }
  saveImported(owner, candidate) {
    assertNotDeleting(this, owner, candidate.id);
    requireSba(importedId(candidate.id) && candidate.instance.id === candidate.id);
    return this.ctx.storage.transactionSync(() => {
      this.importGuard(owner); const sql = this.ctx.storage.sql, saved = sql.exec('SELECT record FROM service_imports WHERE id=?', candidate.id).toArray()[0];
      if (saved) { const prior = JSON.parse(saved.record); requireSba(sameImport(prior.candidate, candidate) && prior.candidate.instance.application.id === candidate.instance.application.id && prior.candidate.instance.application.repository === candidate.instance.application.repository); return prior; }
      if (candidate.instance.connections) for (const ref of Object.values(candidate.instance.connections)) this.activeConnection(ref.id, ref.revision);
      requireSba(sql.exec('SELECT COUNT(*) AS n FROM service_imports').one().n < 1024);
      const record = { id: candidate.id, candidate, createdAt: Date.now() };
      sql.exec('INSERT INTO service_imports VALUES(?,?)', record.id, JSON.stringify(record)); return record;
    });
  }
  ensurePreflight(owner,input){return ensurePreflight(this,owner,input);}
  checkConnections(owner, refs) { return checkConnections(this, owner, refs); }
  async deploymentDraft(owner, raw, preloadedApplication = null) {
    if (raw?.instance?.id || raw?.instanceId) assertNotDeleting(this, owner, raw.instance?.id ?? raw.instanceId);
    if (raw?.action === 'recover') {
      this.ctx.storage.transactionSync(() => this.resourceGuard(owner));
      return recoveryDraft(this, owner, raw);
    }
    if (raw?.action === 'repair') {
      this.ctx.storage.transactionSync(() => this.resourceGuard(owner));
      return serviceRepairDraft(this, owner, raw);
    }
    if (['rehearse', 'destroy-preview'].includes(raw?.action)) {
      this.ctx.storage.transactionSync(() => this.resourceGuard(owner));
      return servicePreviewDraft(this, owner, raw);
    }
    const replacement = raw?.action === 'supersede' ? await supersessionInput(this, owner, raw) : null;
    const input=deploymentInput(replacement?.input ?? raw);this.ctx.storage.transactionSync(()=>this.resourceGuard(owner));
    const {row:github,sealed}=this.activeConnection(input.github.id,input.github.revision);requireSba(github.provider==='github');
    const repository=applicationRepository(github,input.repository);
    if(preloadedApplication)requireSba(preloadedApplication.repository===repository&&preloadedApplication.sourceSha===input.sourceSha);
    const candidate=preloadedApplication??await readApplication(this.env,repository,input.sourceSha,await openToken(this.env.CONNECTIONS_ENCRYPTION_KEY,owner,github,sealed));
    const {manifest,declaration}=candidate;
    this.activeConnection(github.id,github.revision);
    if(input.action==='application')return candidate;
    const application=await withPreflight(this,owner,input.github,candidate,input.environment);
    const base=connectedSbaPolicy(this.env,manifest.runtime);
    const {row:cloudflare}=this.activeConnection(input.cloudflare.id,input.cloudflare.revision);requireSba(cloudflare.provider==='cloudflare');
    let resources={},automatic=null;
    if(declaration.schemaVersion===2){automatic=await automaticDraft(this,owner,input,application);resources=automatic.resources;}
    else {requireSba(!Object.hasOwn(input,'accounts')&&!Object.hasOwn(input,'domains')&&!Object.hasOwn(input,'administrator'));
    for(const field of declaration.resources){const ref=connectionReference(input.resources[field.key]);const stored=this.ctx.storage.sql.exec('SELECT metadata FROM resources WHERE id=?',ref.id).toArray()[0];requireSba(stored);const row=JSON.parse(stored.metadata);
      requireSba(row.revision===ref.revision&&row.connectionId===cloudflare.id&&row.connectionRevision===cloudflare.revision);requirePlan(Date.now()-row.checkedAt<=300000,'resource-listing-expired');resources[field.key]=row;}
    requireSba(Object.keys(input.resources).length===declaration.resources.length);}
    const configuration=automatic?.configuration??deploymentConfiguration(declaration,input.values,resources,cloudflare.target);
    const policy={...base,github:{...base.github,applicationRepository:repository},sourceSha:input.sourceSha,environment:input.environment,configuration,secretNames:manifest.secrets};
    sbaPolicy({...this.env,SBA_POLICY:JSON.stringify(policy)});
    const plan={application,policy,connections:{github:input.github,cloudflare:input.cloudflare},resources,configuration,...(automatic??{})};
    if(replacement)plan.supersedes=replacement.supersedes;
    if(input.instance)plan.operation=await updateOperation(this,owner,input.instance,plan,input.domainMigration?Object.keys(input.domains):null);
    if(input.domainMigration)plan.operation.domainSelections=structuredClone(input.domains);
    if(manifest.pipeline) application.executionPlan=await modulePlan(this.env,plan);
    sbaRequest(plan.policy,'service-update-validation',manifest,plan.operation??null,application.executionPlan);
    if(replacement)await checkSupersession(this,owner,plan,false);
    return {...plan,digest:await sbaDigest({application,policy,connections:plan.connections,resources,...(automatic?{accounts:plan.accounts,credentials:plan.credentials}:{}),...(plan.applicationSecrets?{applicationSecrets:plan.applicationSecrets}:{}),...(plan.operation?{operation:plan.operation}:{}),...(replacement?{supersedes:plan.supersedes}:{})})};
  }
  deploymentGuard(owner){
    this.resourceGuard(owner);const sql=this.ctx.storage.sql,tables=sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('connection_deployment_meta','connection_deployments')").toArray();
    if(!tables.length){sql.exec('CREATE TABLE connection_deployment_meta (version INTEGER PRIMARY KEY CHECK(version=1))');sql.exec('INSERT INTO connection_deployment_meta VALUES(1)');sql.exec('CREATE TABLE connection_deployments (task TEXT PRIMARY KEY,record TEXT NOT NULL)');}
    else requireSba(tables.length===2&&sql.exec('SELECT version FROM connection_deployment_meta').toArray().length===1);
    sql.exec(`CREATE INDEX IF NOT EXISTS deployment_instance ON connection_deployments(${instanceKey})`);
  }
  instanceEntries(owner, instanceId, headOnly = false) {
    return this.ctx.storage.transactionSync(() => {
      this.deploymentGuard(owner);
      return instanceRecords(this.ctx.storage.sql, instanceId, headOnly);
    });
  }
  resourceCapacity() { return resourceCapacity(this.ctx.storage.sql); }
  async reserveDeployment(owner,taskId,plan,queued=false){
    if(plan.supersedes && !this.deploymentRecord(owner,taskId))await checkSupersession(this,owner,plan,true);
    connectedTaskId(taskId);return this.ctx.storage.transactionSync(()=>{
      this.deploymentGuard(owner);const sql=this.ctx.storage.sql,prior=sql.exec('SELECT record FROM connection_deployments WHERE task=?',taskId).toArray()[0];
      requireSba(!this.deploymentCancellation(owner,taskId));
      const record={taskId,digest:plan.digest,connections:plan.connections,accountId:null,createdAt:Date.now(),service:serviceSummary(taskId,plan)};
      if(plan.application.preflight)record.preflight=plan.application.preflight;
      if(plan.application.executionPlan)record.executionPlan=plan.application.executionPlan;
      if(plan.operation?.domainMigration)record.domainMigration={selections:plan.operation.domainSelections,edges:plan.operation.domainMigration};
      assertNotRetired(this,owner,record.service.id);
      // 声明路径可能嵌套；账号身份以已核验的 Cloudflare 连接为准。
      const cloudflare=this.row(plan.connections.cloudflare.id);requireSba(cloudflare);record.accountId=JSON.parse(cloudflare.metadata).target;
      if(prior){const old=JSON.parse(prior.record);requireSba(old.digest===record.digest);return {...old,alreadyReserved:true};}
      consumeQueue(sql,taskId,plan.digest,queued);
      if(plan.supersedes)finishSupersession(this,owner,plan,record);
      else if(plan.operation){const source=plan.operation.action==='preview'?plan.operation.context.source:{instanceId:plan.operation.instanceId,taskId:plan.operation.previousTaskId};assertNotDeleting(this,owner,source.instanceId);requireSba(instanceRecords(sql,source.instanceId,true)[0]?.taskId===source.taskId);}
      for(const ref of Object.values(plan.connections))this.activeConnection(ref.id,ref.revision);
      for(const row of Object.values(plan.resources)){if(plan.accounts&&row.provision)continue;const current=sql.exec('SELECT metadata FROM resources WHERE id=?',row.id).toArray()[0];requireSba(current&&JSON.parse(current.metadata).revision===row.revision);requirePlan(continuesInstance(plan)||Date.now()-row.checkedAt<=300000,'resource-listing-expired');}
      if(plan.credentials)record.credentials=plan.credentials;
      if(plan.accounts)record.accountIds=deploymentAccountIds(plan,record.accountId);
      reserveBootstrap(this,owner,taskId,plan);
      reserveApplicationSecrets(this,owner,taskId,plan);
      if(plan.applicationSecrets)record.applicationSecrets=plan.applicationSecrets;
      if(createsResources(plan)){requirePlan(this.resourceCapacity()+Object.keys(plan.resources).length<=128,'capacity-limit-reached');record.preparation={phase:'reserved',intent:plan,resources:{}};}
      requirePlan(sql.exec('SELECT COUNT(*) AS n FROM connection_deployments').one().n<4096,'capacity-limit-reached');sql.exec('INSERT INTO connection_deployments VALUES(?,?)',taskId,JSON.stringify(record));return record;
    });
  }
  deploymentIndex(owner){return this.ctx.storage.transactionSync(()=>{this.deploymentGuard(owner);return this.ctx.storage.sql.exec('SELECT record FROM connection_deployments ORDER BY rowid DESC').toArray().map(r=>JSON.parse(r.record));});}
  deploymentRecord(owner, taskId) {
    connectedTaskId(taskId);
    return this.ctx.storage.transactionSync(() => {
      this.deploymentGuard(owner);
      const [row] = this.ctx.storage.sql.exec('SELECT record FROM connection_deployments WHERE task=?', taskId);
      if (!row) return null;
      const record = JSON.parse(row.record);
      requireSba(record?.taskId === taskId);
      return record;
    });
  }
  deploymentSummaries(owner, recentOnly=false) {
    return this.ctx.storage.transactionSync(() => {
      this.deploymentGuard(owner);
      const rows = this.ctx.storage.sql.exec(
        "SELECT task, json_extract(record,'$.taskId','$.createdAt') AS summary FROM connection_deployments ORDER BY rowid DESC LIMIT ?",recentOnly?32:-1);
      const tasks=Array.from(rows, ({ task, summary }) => {
        const [taskId, createdAt] = JSON.parse(summary);
        requireSba(connectedTaskId(task) === taskId && Number.isSafeInteger(createdAt) && createdAt > 0);
        return { taskId, createdAt };
      });
      return recentOnly?{tasks,available:this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM connection_deployments').one().n}:tasks;
    });
  }
  activeServiceHead(owner, taskId) {
    return this.ctx.storage.transactionSync(() => {
      const entry = this.deploymentRecord(owner, taskId);
      requireSba(entry);
      const instanceId = serviceId(entry);
      assertNotDeleting(this, owner, instanceId);
      requireSba(instanceRecords(this.ctx.storage.sql, instanceId, true)[0]?.taskId === taskId);
      return instanceId;
    });
  }
  markPreviewDeleted(owner,instanceId){
    connectedTaskId(instanceId);
    return this.ctx.storage.transactionSync(()=>{
      this.deploymentGuard(owner);
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS preview_deleted_instances (instance TEXT PRIMARY KEY,deleted_at INTEGER NOT NULL)');
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO preview_deleted_instances VALUES(?,?)',instanceId,Date.now());
    });
  }
  deletedInstanceIds(owner){
    return this.ctx.storage.transactionSync(()=>{
      this.guard(owner);const sql=this.ctx.storage.sql,ids=[];
      if(sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='service_deletions'").toArray().length){
        for(const row of sql.exec('SELECT instance,record FROM service_deletions').toArray())if(JSON.parse(row.record).status==='deleted')ids.push(row.instance);
      }
      if(sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='preview_deleted_instances'").toArray().length){
        for(const row of sql.exec('SELECT instance FROM preview_deleted_instances').toArray())ids.push(row.instance);
      }
      return ids;
    });
  }
  serviceIndexData(owner){
    return this.ctx.storage.transactionSync(()=>{
      this.deploymentGuard(owner);
      const deployments = [], seen = new Set();
      const rows = this.ctx.storage.sql.exec("SELECT task,json_extract(record,'$.taskId','$.createdAt','$.service') AS summary FROM connection_deployments ORDER BY rowid DESC");
      for (const { task, summary } of rows) {
        const [taskId, createdAt, service] = JSON.parse(summary);
        requireSba(connectedTaskId(task) === taskId && Number.isSafeInteger(createdAt) && createdAt > 0);
        const id = connectedTaskId(service === null ? taskId : service.id);
        if (!seen.has(id)) deployments.push({ taskId, createdAt, service });
        seen.add(id);
      }
      const retired=this.retirementIndex(owner),deleted=this.deletedInstanceIds(owner),imported=this.importedIndex(owner);
      return {deployments,excluded:[...new Set([...retired.map(row=>row.instanceId),...deleted])],imported};
    });
  }
  serviceLookup(owner,instanceId){
    return this.ctx.storage.transactionSync(()=>{
      this.guard(owner);const isImported=importedId(instanceId);
      if(!isImported)connectedTaskId(instanceId);
      const imported=isImported?this.importedIndex(owner).find(row=>row.id===instanceId)??null:null;
      if (!isImported) this.deploymentGuard(owner);
      const entries=isImported?[]:instanceRecords(this.ctx.storage.sql,instanceId);
      return {imported,entries,retirement:retirementRecord(this,owner,instanceId),deletion:deletionRecord(this,owner,instanceId),
        observation:serviceObservation(this,entries[0]?.taskId)};
    });
  }
  deploymentCancellation(owner,taskId){
    ownerId(owner);connectedTaskId(taskId);const sql=this.ctx.storage.sql;
    requireSba(sql.exec('SELECT owner FROM connection_owner WHERE id=1').one().owner===owner);
    if(!sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='connection_cancelled_deployments'").toArray().length)return null;
    const row=sql.exec('SELECT record FROM connection_cancelled_deployments WHERE task=?',taskId).toArray()[0];
    if(!row)return null;const record=cancellationRecord(JSON.parse(row.record));requireSba(record.owner===owner&&record.taskId===taskId);return record;
  }
  cancelAbsentDeployment(owner,identity){
    cancellationIdentity(identity);requireSba(identity.owner===owner);
    return this.ctx.storage.transactionSync(()=>{
      this.deploymentGuard(owner);const sql=this.ctx.storage.sql;
      // Absence and the fence are decided in the same transaction as reservation.
      // A prior reservation may already hold account claims; never erase or transfer it.
      requireSba(!sql.exec('SELECT task FROM connection_deployments WHERE task=?',identity.taskId).toArray().length);
      const head=instanceRecords(sql,identity.instanceId,true)[0];
      requireSba(head?.taskId===identity.previousTaskId);
      const prior=this.deploymentCancellation(owner,identity.taskId);
      if(prior){requireSba(sameCancellation(prior,identity));return prior;}
      sql.exec('CREATE TABLE IF NOT EXISTS connection_cancelled_deployments (task TEXT PRIMARY KEY,record TEXT NOT NULL)');
      requireSba(sql.exec('SELECT COUNT(*) AS n FROM connection_cancelled_deployments').one().n<512);
      const record={...identity,cancelledAt:Date.now()};
      sql.exec('INSERT INTO connection_cancelled_deployments VALUES(?,?)',identity.taskId,JSON.stringify(record));return record;
    });
  }
  inspectPreparationRecovery(owner,taskId){return inspectPreparationRecovery(this,owner,taskId);}
  beginPreparationRecovery(owner,taskId,digest,recoveryId){return beginPreparationRecovery(this,owner,taskId,digest,recoveryId);}
  provisionDeployment(owner,taskId,plan,recoveryId=null){return provisionDeployment(this,owner,taskId,plan,recoveryId);}
  async deploymentCredential(owner,taskId,provider){
    this.ctx.storage.transactionSync(()=>this.deploymentGuard(owner));connectedTaskId(taskId);
    const saved=this.ctx.storage.sql.exec('SELECT record FROM connection_deployments WHERE task=?',taskId).toArray()[0];requireSba(saved);const record=JSON.parse(saved.record);
    if(provider.startsWith('application:'))return applicationCredential(this,owner,record,provider);
    if(provider==='repair-disabled'){requireSba(record.service.action==='repair'&&Object.values(record.credentials??{}).includes(provider));return 'repair-not-applicable';}
    if(provider==='bootstrap-disabled'||provider.startsWith('bootstrap:'))return bootstrapCredential(this,owner,record,provider);
    const stored=this.row(record.connections[provider].id);requireSba(stored);
    requireSba(provider==='github'||provider==='cloudflare'||Object.values(record.credentials??{}).includes(provider));
    const row=JSON.parse(stored.metadata),key=this.env.CONNECTIONS_ENCRYPTION_KEY;
    requireSba(row.provider===(provider==='github'?'github':'cloudflare'));
    const token=await openToken(key,owner,row,stored.sealed);
    if(row.parentId){
      // A disable is not revocation of an existing approval. But never return a
      // failed repository credential or a token replaced by parent rotation.
      requireSba(row.state!=='failed');
      const parent=this.row(row.parentId);requireSba(parent);
      const metadata=JSON.parse(parent.metadata);
      requireSba(metadata.provider==='github'&&metadata.target.startsWith('@')&&token===await openToken(key,owner,metadata,parent.sealed));
    }
    return token;
  }
  async mutate(owner, raw) {
    if (raw?.action === 'connect') return connectBrand(this,owner,raw);
    if (raw?.action === 'use-repository') return useRepository(this,owner,raw);
    const input = connectionInput(raw);
    this.ctx.storage.transactionSync(() => this.guard(owner));
    if (input.action === 'create') {
      const digest = await connectionDigest(input), existing = this.row(input.id);
      if (existing) {
        if (existing.digest !== digest) throw new Error('id conflict');
        return { connection: connectionMetadata(JSON.parse(existing.metadata)) };
      }
      if (this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM connections').one().n >= 32) throw new Error('capacity');
      const check = await verifyConnection(input, input.token);
      if (!check.ok) return { error: 'verification-failed' };
      const time = Date.now();
      const metadata = { id: input.id, name: input.name, provider: input.provider, target: input.target,
        revision: 1, state: 'verified', check: check.code, checkedAt: time, createdAt: time, updatedAt: time };
      const sealed = await sealToken(this.env.CONNECTIONS_ENCRYPTION_KEY, owner, metadata, input.token);
      return this.ctx.storage.transactionSync(() => {
        this.guard(owner); const race = this.row(input.id);
        if (race) { if (race.digest !== digest) throw new Error('id conflict'); return { connection: connectionMetadata(JSON.parse(race.metadata)) }; }
        if (this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM connections').one().n >= 32) throw new Error('capacity');
        this.ctx.storage.sql.exec('INSERT INTO connections(id,metadata,sealed,digest) VALUES(?,?,?,?)', input.id, JSON.stringify(metadata), sealed, digest);
        return { connection: connectionMetadata(metadata) };
      });
    }
    const stored = this.row(input.id); if (!stored) throw new Error('missing connection');
    const metadata = JSON.parse(stored.metadata);
    if (metadata.revision !== input.revision || metadata.state === 'disabled') throw new Error('stale connection');
    const children = () => metadata.provider === 'github' && metadata.target.startsWith('@') ?
      this.ctx.storage.sql.exec('SELECT id,metadata FROM connections WHERE id!=?', input.id).toArray()
        .map(r => ({ id: r.id, metadata: JSON.parse(r.metadata) }))
        .filter(r => r.metadata.parentId === input.id && r.metadata.state !== 'disabled') : [];
    if (input.action === 'rotate') {
      if (metadata.parentId) throw new Error('derived connection rotates via parent');
      const check = await verifyConnection(metadata, input.token);
      if (!check.ok) return { error: 'verification-failed' };
      const time = Date.now(), nextRevision = metadata.revision + 1;
      const next = { ...metadata, revision: nextRevision, state: 'verified', check: check.code, checkedAt: time, updatedAt: time };
      const resealed = await sealToken(this.env.CONNECTIONS_ENCRYPTION_KEY, owner, next, input.token);
      const derived = await Promise.all(children().map(async child => {
        const childCheck = await verifyConnection(child.metadata, input.token);
        const childNext = { ...child.metadata, parentRevision: nextRevision, revision: child.metadata.revision + 1,
          state: childCheck.ok ? 'verified' : 'failed', check: childCheck.code, checkedAt: time, updatedAt: time };
        const childSealed = childCheck.ok ? await sealToken(this.env.CONNECTIONS_ENCRYPTION_KEY, owner, childNext, input.token) : null;
        return { id: child.id, expectedRevision: child.metadata.revision, next: childNext, sealed: childSealed };
      }));
      return this.ctx.storage.transactionSync(() => {
        this.guard(owner); const current = JSON.parse(this.row(input.id).metadata);
        if (current.revision !== input.revision || current.state === 'disabled') throw new Error('stale connection');
        const expectedChildren = new Map(derived.map(item => [item.id, item.expectedRevision])), currentChildren = children();
        if (currentChildren.length !== derived.length || currentChildren.some(child => expectedChildren.get(child.id) !== child.metadata.revision)) throw new Error('stale connection');
        this.ctx.storage.sql.exec('UPDATE connections SET metadata=?,sealed=? WHERE id=?', JSON.stringify(next), resealed, input.id);
        for (const item of derived) {
          if (item.sealed) this.ctx.storage.sql.exec('UPDATE connections SET metadata=?,sealed=? WHERE id=?', JSON.stringify(item.next), item.sealed, item.id);
          else this.ctx.storage.sql.exec('UPDATE connections SET metadata=? WHERE id=?', JSON.stringify(item.next), item.id);
        }
        return { connection: connectionMetadata(next) };
      });
    }
    let check, parentRef, resealed = null;
    if (input.action === 'verify') {
      try {
        const source = metadata.parentId ? this.activeConnection(metadata.parentId) : { row: metadata, sealed: stored.sealed };
        if (metadata.parentId) parentRef = source.row;
        const plain = await openToken(this.env.CONNECTIONS_ENCRYPTION_KEY, owner, source.row, source.sealed);
        check = await verifyConnection(metadata, plain);
        if (check.ok) resealed = await sealToken(this.env.CONNECTIONS_ENCRYPTION_KEY, owner, metadata, plain);
      } catch { check = { ok: false, code: 'credential-unavailable' }; }
    }
    return this.ctx.storage.transactionSync(() => {
      this.guard(owner); const current = JSON.parse(this.row(input.id).metadata);
      if (current.revision !== input.revision || current.state === 'disabled') throw new Error('stale connection');
      if (parentRef) this.activeConnection(parentRef.id,parentRef.revision);
      const now = Date.now(), nextRevision = current.revision + 1;
      const next = { ...current, revision: nextRevision, updatedAt: now, ...(check?.ok && parentRef ? { parentRevision: parentRef.revision } : {}),
        ...(check ? { state: check.ok ? 'verified' : 'failed', check: check.code, checkedAt: now } : { state: 'disabled' }) };
      if (resealed) this.ctx.storage.sql.exec('UPDATE connections SET metadata=?,sealed=? WHERE id=?', JSON.stringify(next), resealed, input.id);
      else this.ctx.storage.sql.exec('UPDATE connections SET metadata=? WHERE id=?', JSON.stringify(next), input.id);
      if (check?.ok) for (const child of children()) {
        const live = this.row(child.id); if (!live) continue;
        const liveMeta = JSON.parse(live.metadata);
        if (liveMeta.state === 'disabled' || liveMeta.parentRevision !== current.revision) continue;
        this.ctx.storage.sql.exec('UPDATE connections SET metadata=? WHERE id=?', JSON.stringify({ ...liveMeta, parentRevision: nextRevision, updatedAt: now }), child.id);
      }
      return { connection: connectionMetadata(next) };
    });
  }
}
