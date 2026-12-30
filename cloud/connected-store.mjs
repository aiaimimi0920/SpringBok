import { DurableObject } from 'cloudflare:workers';
import { recheckModules } from './module-plan.mjs';
import { readTiming, performanceSample } from './performance.mjs';
import { SbaDeployment, needsDispatchDiscovery } from './sba-store.mjs';
import { ownerId } from './connections-contract.mjs';
import { lockIndex } from './control-recovery.mjs';
import { sbaPolicy, connectedSbaPolicy, sbaRequest, sbaDigest, canonicalSba, requireSba, requirePlan, exactSba } from './sba-control.mjs';
import { importedId } from './service-import.mjs';
import { cancellationRecord } from './deployment-cancellation.mjs';
import { deploymentScope } from './deployment-suite.mjs';
import { migratedClaimKeys } from './domain-migration.mjs';
import { activeTask, availableLane, laneStatus, releaseLane, takeLane } from './deployment-lanes.mjs';
import { repairPreviewContext, repairPreviewBaseline } from '../src/sba/repair.mjs';
import { repairCleanupContext, cleanupRepairable, repairedCleanup } from '../src/sba/cleanup-repair.mjs';
import { partialCleanupRepairable, repairCleanupProgress } from '../src/sba/cleanup-progress.mjs';
import { missingDeadlineReceipt, validateLateEnvelope, recoveredJob } from './late-receipt.mjs';
import { sbaSummary } from './sba-control.mjs';
import { createGithubExecutor } from '../src/sba/github.mjs';
import { recoverSbaReceipt } from '../src/sba/artifact.mjs';
import { appendCheckpoint, readCheckpoints } from './deployment-checkpoints.mjs';
import { recoveryEnabled, recoveryParent, inspectService } from './service-recovery.mjs';
import { transferWriter } from './engine-adapter.mjs';
import { engineState, engineAudit, recordHeartbeat } from './engine-state.mjs';
export const connectedTaskId = value => { requireSba(typeof value==='string'&&/^dc-[a-f0-9]{32}$/.test(value));return value; };
export const connectedStub = (env,taskId) => env.CONNECTED_TASKS.get(env.CONNECTED_TASKS.idFromName(`connected/v1/${connectedTaskId(taskId)}`));
export const accountStub = (env,accountId) => {requireSba(deploymentScope(accountId));return env.DEPLOYMENT_LOCKS.get(env.DEPLOYMENT_LOCKS.idFromName(`deployment-account/v1/${accountId}`));};
export class ConnectedDeployment extends SbaDeployment {
  async receiptObservation(actor, original, preloadedPlan = null) {
    const plan=preloadedPlan??(await this.bootstrap(actor)).plan,sql=this.ctx.storage.sql;
    if(!sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='connected_late_receipt'").toArray().length)return null;
    const rows=sql.exec('SELECT * FROM connected_late_receipt').toArray();
    requireSba(rows.length===1&&rows[0].id===1);
    const record=JSON.parse(rows[0].record);
    requireSba(await sbaDigest(record)===rows[0].digest);
    return {record,job:recoveredJob(original,plan.policy,record)};
  }
  async inspect(actor) {
    const original=await super.inspect(actor),observation=await this.receiptObservation(actor,original);
    return observation?.job??original;
  }
  async snapshot(actor) {
    const original=await super.snapshot(actor),raw=await super.inspect(actor),observation=await this.receiptObservation(actor,raw);
    return observation?{...original,...sbaSummary(observation.job),receiptRecovery:{original:sbaSummary(observation.record.original),observedAt:observation.record.observedAt}}:original;
  }
  async fullState(actor) {
    let record;
    try { record=await this.bootstrap(actor); } catch { return {uninitialized:true}; }
    const {job:raw,snapshot:base,attempts}=await this.inspectBundle(actor);
    const observation=await this.receiptObservation(actor,raw,record.plan);
    const job=observation?.job??raw;
    const snapshot=observation?{...base,...sbaSummary(observation.job),receiptRecovery:{original:sbaSummary(observation.record.original),observedAt:observation.record.observedAt}}:base;
    const sql=this.ctx.storage.sql;
    const checkpoints=await readCheckpoints(sql,record,raw);
    if(checkpoints)snapshot.checkpoints=checkpoints;
    if(job) snapshot.timing=readTiming(sql,job,observation?.record.observedAt);
    if (raw?.permitId && raw.request.schemaVersion === 3 && raw.request.action !== 'verify') snapshot.engine = await engineState(sql,raw);
    const verification=sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='connected_verification'").toArray().length?JSON.parse(sql.exec('SELECT record FROM connected_verification WHERE id=1').one().record):null;
    const laneReleased=this.laneReleased();
    return {uninitialized:false,record,job,snapshot,attempts,verification,laneReleased};
  }
  async performanceSample(actor) {
    const {job,snapshot,record,attempts}=await this.fullState(actor);
    return job?performanceSample(job,snapshot.timing,record.plan,attempts):null;
  }
  async artifactObservation(taskId,digest,runId,id,hit) {
    const job=await super.pending(taskId,digest);
    requireSba(job.request.executionPlan?.artifacts.some(a=>a.id===id) && typeof hit==='boolean' && (job.runId===null || job.runId===runId));
    const sql=this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS artifact_reads (run INTEGER, module TEXT, hit INTEGER, PRIMARY KEY(run,module))');
    sql.exec('INSERT OR IGNORE INTO artifact_reads VALUES(?,?,?)',runId,id,Number(hit));
  }
  async checkpoint(runId,input) {
    const record=await this.bootstrap(),job=await super.inspect(record.owner);
    return this.ctx.blockConcurrencyWhile(()=>appendCheckpoint(this.ctx,record,job,runId,input));
  }
  async heartbeat(runId,input) {
    const record=await this.bootstrap(),job=await super.inspect(record.owner);
    return recordHeartbeat(this.ctx.storage.sql,job,runId,input);
  }
  async fenceRecovery(owner,taskId,context) {
    const bundle = await this.fullState(owner), parent = await recoveryParent(bundle);
    requireSba(recoveryEnabled(this.env) && Object.keys(parent).every(k => parent[k] === context[k]));
    const sql=this.ctx.storage.sql, event={taskId,context}, digest=await sbaDigest(event);
    return this.ctx.storage.transactionSync(()=>{
      if (!bundle.job.result) requireSba(!sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='connected_late_receipt'").toArray().length);
      sql.exec('CREATE TABLE IF NOT EXISTS recovery_fence (id INTEGER PRIMARY KEY CHECK(id=1),digest TEXT NOT NULL)');
      sql.exec('INSERT OR IGNORE INTO recovery_fence VALUES(1,?)',digest);
      requireSba(sql.exec('SELECT digest FROM recovery_fence').one().digest===digest);
      return true;
    });
  }
  laneReleased() {
    const sql=this.ctx.storage.sql;
    return sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='connected_lane_release'").toArray().length>0 &&
      sql.exec('SELECT id FROM connected_lane_release WHERE id=1').toArray().length===1;
  }
  async markLaneReleased(actor) {
    ownerId(actor);await this.bootstrap(actor);
    this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql;
      sql.exec('CREATE TABLE IF NOT EXISTS connected_lane_release (id INTEGER PRIMARY KEY CHECK(id=1),released_at INTEGER NOT NULL)');
      sql.exec('INSERT OR IGNORE INTO connected_lane_release VALUES(1,?)',Date.now());
    });
  }
  async settle(actor,envelope) {
    let raw=await super.inspect(actor);
    if(raw?.status==='running') {
      try{return await super.settle(actor,envelope);}
      catch(error){raw=await super.inspect(actor);if(!missingDeadlineReceipt(raw))throw error;}
    }
    if(!missingDeadlineReceipt(raw))return super.settle(actor,envelope);
    const {plan}=await this.bootstrap(actor);
    validateLateEnvelope(raw,plan.policy,envelope);
    const prior=await this.receiptObservation(actor,raw);
    if(prior){requireSba(canonicalSba(prior.record.envelope)===canonicalSba(envelope));return this.snapshot(actor);}
    const record={original:raw,envelope,observedAt:Date.now()},digest=await sbaDigest(record);
    this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql;
      requireSba(!sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='recovery_fence'").toArray().length);
      sql.exec('CREATE TABLE IF NOT EXISTS connected_late_receipt (id INTEGER PRIMARY KEY CHECK(id=1),record TEXT NOT NULL,digest TEXT NOT NULL)');
      const existing=sql.exec('SELECT record FROM connected_late_receipt WHERE id=1').toArray()[0];
      if(existing)requireSba(canonicalSba(JSON.parse(existing.record).envelope)===canonicalSba(envelope));
      else sql.exec('INSERT INTO connected_late_receipt VALUES(1,?,?)',JSON.stringify(record),digest);
    });
    return this.snapshot(actor);
  }
  uninitialized() {
    return this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND (name IN ('connected_bootstrap','connected_cancellation') OR name LIKE 'sba_%')").toArray().length === 0;
  }
  cancellation(owner,taskId){
    ownerId(owner);connectedTaskId(taskId);requireSba(this.ctx.id.toString()===this.env.CONNECTED_TASKS.idFromName(`connected/v1/${taskId}`).toString());
    const sql=this.ctx.storage.sql;
    if(!sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='connected_cancellation'").toArray().length)return null;
    const record=cancellationRecord(JSON.parse(sql.exec('SELECT record FROM connected_cancellation WHERE id=1').one().record));
    requireSba(record.owner===owner&&record.taskId===taskId);return record;
  }
  cancelUninitialized(owner,record){
    cancellationRecord(record);requireSba(record.owner===owner);
    return this.ctx.storage.transactionSync(()=>{
      const prior=this.cancellation(owner,record.taskId);
      if(prior){requireSba(canonicalSba(prior)===canonicalSba(record));return prior;}
      requireSba(this.uninitialized());
      this.ctx.storage.sql.exec('CREATE TABLE connected_cancellation (id INTEGER PRIMARY KEY CHECK(id=1),record TEXT NOT NULL)');
      this.ctx.storage.sql.exec('INSERT INTO connected_cancellation VALUES(1,?)',JSON.stringify(record));return record;
    });
  }
  async initialize(owner,taskId,plan){
    ownerId(owner);connectedTaskId(taskId);requireSba(this.env.ENABLE_CONNECTED_DEPLOYMENTS==='yes');
    requireSba(this.ctx.id.toString()===this.env.CONNECTED_TASKS.idFromName(`connected/v1/${taskId}`).toString());
    const current=connectedSbaPolicy(this.env,plan.application.manifest.runtime),policy=sbaPolicy({...this.env,SBA_POLICY:JSON.stringify(plan.policy)});
    requireSba(canonicalSba({...policy.github,applicationRepository:current.github.applicationRepository})===canonicalSba(current.github)&&policy.runnerOrigin===current.runnerOrigin);
    const record={owner,taskId,plan},digest=await sbaDigest(record);
    return this.ctx.storage.transactionSync(()=>{
      requireSba(!this.cancellation(owner,taskId));
      const exists=this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='connected_bootstrap'").toArray();
      if(!exists.length){
        requireSba(this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sba_%'").toArray().length===0);
        this.ctx.storage.sql.exec('CREATE TABLE connected_bootstrap (id INTEGER PRIMARY KEY CHECK(id=1),record TEXT NOT NULL,digest TEXT NOT NULL)');
        this.ctx.storage.sql.exec('INSERT INTO connected_bootstrap VALUES(1,?,?)',JSON.stringify(record),digest);
      }else{const rows=this.ctx.storage.sql.exec('SELECT * FROM connected_bootstrap').toArray();requireSba(rows.length===1&&rows[0].digest===digest&&canonicalSba(JSON.parse(rows[0].record))===canonicalSba(record));}
      return {initialized:true};
    });
  }
  async bootstrap(actor=null){
    requireSba(!this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='connected_cancellation'").toArray().length);
    const rows=this.ctx.storage.sql.exec('SELECT * FROM connected_bootstrap').toArray();requireSba(rows.length===1&&rows[0].id===1);
    const record=JSON.parse(rows[0].record);exactSba(record,['owner','taskId','plan']);ownerId(record.owner);connectedTaskId(record.taskId);
    requireSba((actor===null||actor===record.owner)&&await sbaDigest(record)===rows[0].digest&&this.ctx.id.toString()===this.env.CONNECTED_TASKS.idFromName(`connected/v1/${record.taskId}`).toString());return record;
  }
  async policyFor(actor){const record=await this.bootstrap(actor);return sbaPolicy({...this.env,SBA_POLICY:JSON.stringify(record.plan.policy)});}
  async requestFor(policy,taskId,manifest){const {plan,taskId:id}=await this.bootstrap();requireSba(id===taskId);return sbaRequest(policy,taskId,manifest,plan.operation??null,plan.application.executionPlan);}
  async begin(actor,input){const record=await this.bootstrap(actor);requireSba(input.request.taskId===record.taskId);return super.begin(actor,input);}
  async attachRun(actor,taskId,outcome,observedSubmission=null){
    const summary=await super.attachRun(actor,taskId,outcome,observedSubmission);
    if(['dispatched','dispatch-unknown'].includes(summary.job?.status))await this.ctx.storage.setAlarm(Date.now()+30000);
    return summary;
  }
  async permit(taskId,requestDigest,runId){
    const {owner,plan}=await this.bootstrap();
    if(plan.operation?.action==='recover') {
      const c=plan.operation.context;
      const {report}=await inspectService(this.env,owner,c.instanceId,c.parentTaskId);
      requireSba(report.modes.includes(c.mode) && canonicalSba({...report.evidence,mode:c.mode})===canonicalSba(c));
    }
    await recheckModules(this.env,plan);
    const result=await super.permit(taskId,requestDigest,runId);
    await this.ctx.storage.setAlarm(Date.now()+30000);
    if (result.request.action === 'recover') {
      requireSba(recoveryEnabled(this.env));
      const sql=this.ctx.storage.sql;
      await engineAudit(sql,result,'intent',null);
      const proof=await transferWriter(this.env,result.request,runId);
      await engineAudit(sql,result,'transferred',proof);
    }
    return result;
  }
  async alarm(){
    if(this.env.ENABLE_CONNECTED_DEPLOYMENTS!=='yes'||!this.env.SBA_GITHUB_TOKEN)return;
    // Let storage and finalization failures reach the runtime’s bounded alarm retry.
    const record=await this.bootstrap(),policy=record.plan.policy;
    let job=await this.inspect(record.owner);
    if(!job)return;
    const executor=createGithubExecutor(policy.github,{token:this.env.SBA_GITHUB_TOKEN});
    if(needsDispatchDiscovery(job)){
      const attempts=await this.unstartedAttempts(record.owner);
      const found=await executor.findDispatchedRun(job.request,job.manifest,attempts.map(attempt=>attempt.job.runId));
      if(found){await super.attachRun(record.owner,record.taskId,found,job.submittedAt);job=await this.inspect(record.owner);}
    }
    if(job.status==='dispatched'&&job.permitId===null&&job.runId!==null){
      const failed = await executor.inspectUnstartedRun(job.runId, job.request, job.manifest).catch(() => null);
      if (failed) await this.markUnknown(record.owner, record.taskId, { runId: job.runId, status: job.status, submittedAt: job.submittedAt });
    }else if(job.status==='running'||missingDeadlineReceipt(job)){
      // While running, the normal schedule retries provider reads. Once past the deadline,
      // a failed read or durable write must reach the runtime's bounded alarm retry instead.
      const outcome = await recoverSbaReceipt(policy.github, job, { token: this.env.SBA_GITHUB_TOKEN }).catch(error => {
        if (job.status !== 'running') throw error;
        return null;
      });
      if (outcome?.status === 'verified-receipt') await this.settle(record.owner, outcome.envelope);
      else if (outcome?.status === 'unknown' && job.status === 'running') await this.markUnknown(record.owner, record.taskId, { runId: job.runId, status: job.status, submittedAt: job.submittedAt });
    }
    const after=await this.inspect(record.owner);
    if(!record.plan.verificationOf&&['succeeded','deployed-unverified'].includes(after?.status)&&!this.laneReleased()){
      const vault=this.env.CONNECTIONS.get(this.env.CONNECTIONS.idFromName(`connections/v1/${record.owner}`));
      const index=await vault.deploymentRecord(record.owner,record.taskId);
      if(index){
        for(const id of index.accountIds??[index.accountId])await accountStub(this.env,id).release(record.taskId);
        if((record.plan.operation?.action==='destroy-preview'||repairedCleanup(after.request??{}))&&after.status==='succeeded'&&record.plan.operation?.instanceId){
          await vault.markPreviewDeleted(record.owner,record.plan.operation.instanceId);
        }
        await this.markLaneReleased(record.owner);
      }
    }else if(['dispatching','dispatched','dispatch-unknown','running'].includes(after?.status)){
      const deadline=after.resultDeadline??after.permitDeadline;
      await this.ctx.storage.setAlarm(Math.min(Date.now()+120000,Math.max(Date.now()+5000,deadline+1000)));
    }
  }
  async verification(actor) {
    await this.bootstrap(actor);
    const sql=this.ctx.storage.sql;
    if(!sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='connected_verification'").toArray().length)return null;
    return JSON.parse(sql.exec('SELECT record FROM connected_verification WHERE id=1').one().record);
  }
  async reserveVerification(actor) {
    const parent=await this.bootstrap(actor),job=await this.inspect(actor);
    requireSba(!parent.plan.verificationOf&&!parent.plan.previewOf&&['deploy','update','repair','recover'].includes(job?.request.action)&&
      ['unknown','failed','succeeded','deployed-unverified'].includes(job.status)&&job.result!==null);
    return this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql;
      sql.exec('CREATE TABLE IF NOT EXISTS connected_verification (id INTEGER PRIMARY KEY CHECK(id=1), record TEXT NOT NULL)');
      const prior=sql.exec('SELECT record FROM connected_verification WHERE id=1').toArray()[0];
      if(prior)return {...JSON.parse(prior.record),dispatch:false};
      const value={taskId:'dc-'+crypto.randomUUID().replaceAll('-',''),parentTaskId:parent.taskId,createdAt:Date.now()};
      sql.exec('INSERT INTO connected_verification VALUES(1,?)',JSON.stringify(value));
      return {...value,dispatch:true};
    });
  }
  recoverUnstarted(){throw new Error('connected recovery not authorized');}
  async authorizeUnstartedRestart(actor){
    const {plan}=await this.bootstrap(actor);
    requireSba(this.env.ENABLE_CONNECTED_DEPLOYMENTS==='yes'&&!plan.verificationOf&&
      ['deploy','update','preview','destroy-preview','repair'].includes(plan.operation?.action??'deploy'));
  }
  recoverAuthorized(){throw new Error('connected recovery not authorized');}
}
export class DeploymentLocks extends DurableObject {
  recoveryIndex(owner, account) { return lockIndex(this, owner, account); }
  // A negative claim occupies only the old task ID, never a resource or a lane.
  // Even an older claimant sees a conflicting identity. Omitting instanceId keeps
  // this tombstone outside the successful instance's claim chain.
  checkSupersession(owner, instanceId, parentTaskId, taskId, digest, scope, seal, fencedRun = false) {
    ownerId(owner); connectedTaskId(instanceId); connectedTaskId(parentTaskId); connectedTaskId(taskId);
    requireSba(taskId !== instanceId && taskId !== parentTaskId && /^[a-f0-9]{64}$/.test(digest) && typeof seal === 'boolean');
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const parent = JSON.parse(sql.exec('SELECT identity FROM deployment_claims WHERE task=?', parentTaskId).one().identity);
      requireSba(parent.owner === owner && parent.taskId === parentTaskId && (parent.instanceId ?? parent.taskId) === instanceId &&
        !parent.superseded && (scope === null || scope === parent.scope));
      const identity = canonicalSba({ owner, taskId, superseded: { instanceId, parentTaskId, digest } });
      const prior = sql.exec('SELECT identity FROM deployment_claims WHERE task=?', taskId).toArray()[0];
      if (fencedRun) requireSba(prior);
      if (fencedRun && prior.identity !== identity) {
        const claim = JSON.parse(prior.identity);
        requireSba(scope && claim.owner === owner && claim.instanceId === instanceId && claim.taskId === taskId &&
          claim.previousTaskId === parentTaskId && claim.scope === scope && claim.digest === digest && !claim.domainMigration &&
          canonicalSba(claim.resourceKeys) === canonicalSba(parent.resourceKeys) && activeTask(sql, taskId));
        requirePlan(sql.exec('SELECT COUNT(*) AS n FROM deployment_claims').one().n < 4096, 'capacity-limit-reached');
        if (seal) {
          // The old job is durably fenced first. Preserve every resource key and every other lane.
          sql.exec('UPDATE deployment_claims SET identity=? WHERE task=?', identity, taskId);
          releaseLane(sql, taskId);
        }
        return { sealed: seal };
      }
      requireSba(fencedRun ? prior?.identity === identity : !prior || prior.identity === identity);
      availableLane(sql, owner, scope);
      requirePlan(sql.exec('SELECT COUNT(*) AS n FROM deployment_claims').one().n + (prior ? 1 : 2) <= 4096, 'capacity-limit-reached');
      if (seal && !prior) sql.exec('INSERT INTO deployment_claims VALUES(?,?)', taskId, identity);
      return { sealed: seal || !!prior };
    });
  }
  checkDomainAvailability(owner,instance,origins) {
    ownerId(owner);connectedTaskId(instance.id);connectedTaskId(instance.previousTaskId);
    requireSba(Array.isArray(origins)&&origins.length>0&&origins.length<=8);
    const sql=this.ctx.storage.sql, prior=JSON.parse(sql.exec('SELECT identity FROM deployment_claims WHERE task=?',instance.previousTaskId).one().identity);
    requireSba(prior.owner===owner&&(prior.instanceId??prior.taskId)===instance.id);
    for(const origin of origins){
      requireSba(typeof origin==='string'&&origin.startsWith('https://')&&origin.length<=261);
      const row=sql.exec('SELECT task FROM deployment_keys WHERE key=?','identity:'+origin).toArray()[0];
      requirePlan(!row||row.task===instance.id,'resource-identity-conflict');
    }
  }
  claimDeletion(owner, instanceId, operationId, accountId, keys, digest) {
    ownerId(owner); connectedTaskId(operationId); requireSba(importedId(instanceId) || /^dc-[a-f0-9]{32}$/.test(instanceId));
    requireSba(this.ctx.id.toString() === this.env.DEPLOYMENT_LOCKS.idFromName(`deployment-account/v1/${accountId}`).toString());
    requireSba(Array.isArray(keys) && keys.length > 0 && keys.length <= 64 && /^[a-f0-9]{64}$/.test(digest));
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const claim = importedId(instanceId) ? sql.exec('SELECT identity FROM import_claims WHERE id=?', instanceId).toArray()[0] : sql.exec('SELECT identity FROM deployment_claims WHERE task=?', instanceId).toArray()[0];
      requireSba(claim && JSON.parse(claim.identity).owner === owner);
      requireSba(sql.exec('SELECT task FROM deployment_lane WHERE id=1').one().task === null);
      for (const key of keys) requireSba(sql.exec('SELECT task FROM deployment_keys WHERE key=?', 'identity:' + key).toArray()[0]?.task === instanceId);
      sql.exec('CREATE TABLE IF NOT EXISTS deletion_claims (operation TEXT PRIMARY KEY, instance TEXT NOT NULL, owner TEXT NOT NULL, digest TEXT NOT NULL, finished INTEGER NOT NULL)');
      sql.exec('INSERT INTO deletion_claims VALUES(?,?,?,?,0)', operationId, instanceId, owner, digest);
      sql.exec('UPDATE deployment_lane SET task=? WHERE id=1', operationId);
      return { claimed: true };
    });
  }
  finishDeletion(owner, instanceId, operationId, digest) {
    ownerId(owner); connectedTaskId(operationId);
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql, row = sql.exec('SELECT * FROM deletion_claims WHERE operation=?', operationId).one();
      requireSba(row.instance === instanceId && row.owner === owner && row.digest === digest);
      if (row.finished) return { released: true };
      requireSba(sql.exec('SELECT task FROM deployment_lane WHERE id=1').one().task === operationId);
      // The deletion inventory certifies current objects, not a historically detached
      // hostname. Do not recycle its reservation on the strength of an unrelated DELETE.
      sql.exec(`DELETE FROM deployment_keys WHERE task=? AND key NOT IN (
        SELECT 'identity:'||json_extract(edge.value,'$.from') FROM deployment_claims d,
          json_each(d.identity,'$.domainMigration') edge WHERE json_extract(d.identity,'$.instanceId')=?
          AND json_type(edge.value,'$.from')='text')`, instanceId, instanceId);
      if (importedId(instanceId)) sql.exec('DELETE FROM import_keys WHERE instance=?', instanceId);
      sql.exec('UPDATE deletion_claims SET finished=1 WHERE operation=?', operationId);
      sql.exec('UPDATE deployment_lane SET task=NULL WHERE id=1');
      return { released: true };
    });
  }
  registerImported(owner, id, accountId, resourceKeys, application) {
    ownerId(owner); requireSba(importedId(id) && Array.isArray(resourceKeys) && resourceKeys.length > 0 && resourceKeys.length <= 64);
    requireSba(this.ctx.id.toString() === this.env.DEPLOYMENT_LOCKS.idFromName(`deployment-account/v1/${accountId}`).toString());
    const keys = [...new Set(resourceKeys)].sort(); requireSba(keys.every(key => typeof key === 'string' && key.length > 0 && key.length <= 256));
    const identity = canonicalSba({ owner, id, keys, application });
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql, tables = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('import_claims','import_keys')").toArray();
      if (sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='deletion_claims'").toArray().length) requireSba(!sql.exec('SELECT operation FROM deletion_claims WHERE instance=?', id).toArray().length);
      if (!tables.length) { sql.exec('CREATE TABLE import_claims (id TEXT PRIMARY KEY, identity TEXT NOT NULL)'); sql.exec('CREATE TABLE import_keys (key TEXT PRIMARY KEY, instance TEXT NOT NULL)'); }
      else requireSba(tables.length === 2);
      const prior = sql.exec('SELECT identity FROM import_claims WHERE id=?', id).toArray()[0];
      if (prior) { requireSba(prior.identity === identity); return { registered: true }; }
      requireSba(sql.exec('SELECT COUNT(*) AS n FROM import_claims').one().n < 1024);
      // Mirror claims into the old key table: a rolled-back controller must also
      // reject deployments onto imported resources, without owning the task lane.
      const deployed = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('deployment_claims','deployment_keys','deployment_lane')").toArray().length;
      requireSba(deployed === 0 || deployed === 3);
      if (!deployed) { sql.exec('CREATE TABLE deployment_claims (task TEXT PRIMARY KEY,identity TEXT NOT NULL)'); sql.exec('CREATE TABLE deployment_keys (key TEXT PRIMARY KEY,task TEXT NOT NULL)'); sql.exec('CREATE TABLE deployment_lane (id INTEGER PRIMARY KEY CHECK(id=1),task TEXT)'); sql.exec('INSERT INTO deployment_lane VALUES(1,NULL)'); }
      for (const key of keys) {
        requireSba(!sql.exec('SELECT task FROM deployment_keys WHERE key=?', 'identity:' + key).toArray().length);
        sql.exec('INSERT INTO import_keys VALUES(?,?)', 'identity:' + key, id);
        sql.exec('INSERT INTO deployment_keys VALUES(?,?)', 'identity:' + key, id);
      }
      sql.exec('INSERT INTO import_claims VALUES(?,?)', id, identity); return { registered: true };
    });
  }
  claim(owner,taskId,accountId,scope,resourceKeys,digest,observed=[],update=null,parallel=false){
    return this.#claim(owner,taskId,accountId,scope,resourceKeys,digest,observed,update,false,parallel);
  }
  async claimRecovery(owner,taskId,accountId,scope,resourceKeys,digest,observed,update,context){
    requireSba(recoveryEnabled(this.env) && context.parentTaskId===update.previousTaskId && context.instanceId===update.instanceId);
    await connectedStub(this.env,update.previousTaskId).fenceRecovery(owner,taskId,context);
    return this.#claim(owner,taskId,accountId,scope,resourceKeys,digest,observed,update,true,true);
  }
  async claimRepair(owner,taskId,accountId,scope,resourceKeys,digest,observed,update,context){
    requireSba(this.env.ENABLE_SERVICE_REPAIR==='yes');
    exactSba(update,['instanceId','previousTaskId']);
    exactSba(context,['repairId','parentTaskId','parentRunId','requestDigest','resultDigest','errorCode',...(Object.hasOwn(context,'preview')?['preview']:[]),
      ...(Object.hasOwn(context,'previewBaseline')?['previewBaseline']:[]),...(Object.hasOwn(context,'cleanup')?['cleanup']:[]),
      ...(Object.hasOwn(context,'cleanupProgress')?['cleanupProgress']:[])]);
    requireSba(context.parentTaskId===update.previousTaskId);
    const parent=connectedStub(this.env,update.previousTaskId),{plan}=await parent.bootstrap(owner),job=await parent.inspect(owner);
    requireSba(!plan.verificationOf&&(plan.operation?.instanceId??update.previousTaskId)===update.instanceId&&
      (Object.hasOwn(context,'cleanup') ? !!plan.previewOf&&(cleanupRepairable(job)||partialCleanupRepairable(job))&&
        canonicalSba(context.cleanupProgress??null)===canonicalSba(repairCleanupProgress(job))&&
        !Object.hasOwn(context,'preview')&&!Object.hasOwn(context,'previewBaseline')&&
        canonicalSba(context.cleanup)===canonicalSba(repairCleanupContext(job.request))&&context.cleanup.context.instanceId===update.instanceId :
      plan.previewOf?!!repairPreviewContext(job?.request??{})&&canonicalSba(context.preview)===canonicalSba(repairPreviewContext(job.request))&&
        (Object.hasOwn(context,'previewBaseline')?canonicalSba(context.previewBaseline)===canonicalSba(repairPreviewBaseline(job.request)):job.request.action==='preview'):
        !Object.hasOwn(context,'preview')&&!Object.hasOwn(context,'previewBaseline')&&['deploy','update','repair'].includes(job?.request.action))&&
      ['unknown','failed'].includes(job?.status)&&job.result?.status===job.status&&!!job.permitId&&
      job.runId===context.parentRunId&&job.requestDigest===context.requestDigest&&await sbaDigest(job.result)===context.resultDigest&&job.result.errorCode===context.errorCode);
    return this.#claim(owner,taskId,accountId,scope,resourceKeys,digest,observed,update,true,true);
  }
  #claim(owner,taskId,accountId,scope,resourceKeys,digest,observed,update,repair,parallel){
    requireSba(deploymentScope(accountId));
    ownerId(owner);connectedTaskId(taskId);requireSba(/^[a-f0-9]{64}$/.test(digest)&&typeof scope==='string'&&scope.length<=300&&Array.isArray(resourceKeys)&&resourceKeys.length<=32&&Array.isArray(observed)&&observed.length<=256);
    requireSba(this.ctx.id.toString()===this.env.DEPLOYMENT_LOCKS.idFromName(`deployment-account/v1/${accountId}`).toString());
    const migrating = update && !repair && Object.hasOwn(update,'domainMigration');
    if(update){exactSba(update,['instanceId','previousTaskId',...(migrating?['domainMigration']:[])]);connectedTaskId(update.instanceId);connectedTaskId(update.previousTaskId);requireSba(taskId!==update.previousTaskId&&taskId!==update.instanceId);}
    const keys=[...new Set(resourceKeys)].sort(),identity=canonicalSba({owner,taskId,scope,resourceKeys:keys,digest,...(update??{})});
    return this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql,tables=sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('deployment_claims','deployment_keys','deployment_lane')").toArray();
      if(!tables.length){sql.exec('CREATE TABLE deployment_claims (task TEXT PRIMARY KEY,identity TEXT NOT NULL)');sql.exec('CREATE TABLE deployment_keys (key TEXT PRIMARY KEY,task TEXT NOT NULL)');sql.exec('CREATE TABLE deployment_lane (id INTEGER PRIMARY KEY CHECK(id=1),task TEXT)');sql.exec('INSERT INTO deployment_lane VALUES(1,NULL)');}
      requireSba(tables.length===0||tables.length===3);
      const prior=sql.exec('SELECT identity FROM deployment_claims WHERE task=?',taskId).toArray()[0];if(prior){requireSba(prior.identity===identity&&activeTask(sql,taskId));return {claimed:true};}
      if (sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='import_keys'").toArray().length) {
        for (const key of [...keys, ...observed.map(value => 'identity:' + value)]) requirePlan(!sql.exec('SELECT instance FROM import_keys WHERE key=?', key).toArray().length, 'resource-identity-conflict');
      }
      takeLane(sql,owner,taskId,parallel?scope:null,repair?update.previousTaskId:null);
      requirePlan(sql.exec('SELECT COUNT(*) AS n FROM deployment_claims').one().n<4096,'capacity-limit-reached');
      let added;
      if(update){
        const claims=sql.exec('SELECT identity FROM deployment_claims ORDER BY rowid').toArray().map(r=>JSON.parse(r.identity));
        const chain=claims.filter(r=>(r.instanceId??r.taskId)===update.instanceId),head=chain.at(-1),root=chain[0];
        requireSba(root?.taskId===update.instanceId&&head?.taskId===update.previousTaskId&&root.owner===owner&&head.owner===owner&&root.scope===scope&&head.scope===scope);
        for(const key of new Set([...root.resourceKeys,...head.resourceKeys].filter(k=>!keys.includes(k)))) requireSba(sql.exec('SELECT task FROM deployment_keys WHERE key=?',key).toArray()[0]?.task===update.instanceId);
        if(migrating) added=migratedClaimKeys(head.resourceKeys,keys,update.domainMigration);
        else requireSba(canonicalSba(head.resourceKeys)===canonicalSba(keys));
      }
      for(const value of observed){requireSba(typeof value==='string'&&value.length<=256);const held=sql.exec('SELECT task FROM deployment_keys WHERE key=?','identity:'+value).toArray()[0];requirePlan(!held||update&&held.task===update.instanceId,'resource-identity-conflict');}
      for(const key of ['environment:'+scope,...keys]){
        requireSba(typeof key==='string'&&key.length<=350);
        const held=sql.exec('SELECT task FROM deployment_keys WHERE key=?',key).toArray()[0];
        if(update&&!added?.has(key))requireSba(held?.task===update.instanceId);
        else if(held)requirePlan(update&&held.task===update.instanceId,'resource-identity-conflict');
        else sql.exec('INSERT INTO deployment_keys VALUES(?,?)',key,update?.instanceId??taskId);
      }
      // v2 resource IDs already known at claim time cannot wait for bindCreated:
      // a parallel task may reach the same ID under a different name.
      if(parallel&&!repair)for(const value of observed)sql.exec('INSERT OR IGNORE INTO deployment_keys VALUES(?,?)','identity:'+value,update?.instanceId??taskId);
      sql.exec('INSERT INTO deployment_claims VALUES(?,?)',taskId,identity);return {claimed:true};
    });
  }
  bindCreated(owner,taskId,digest,keys,instanceId){
    ownerId(owner);connectedTaskId(taskId);connectedTaskId(instanceId);
    requireSba(Array.isArray(keys)&&keys.length<=12&&keys.every(key=>typeof key==='string'&&key.startsWith('identity:')&&key.length<=256));
    return this.ctx.storage.transactionSync(()=>{
      const sql=this.ctx.storage.sql,claim=JSON.parse(sql.exec('SELECT identity FROM deployment_claims WHERE task=?',taskId).one().identity);
      requireSba(claim.owner===owner&&claim.digest===digest&&(claim.instanceId??taskId)===instanceId&&activeTask(sql,taskId));
      for(const key of keys){const prior=sql.exec('SELECT task FROM deployment_keys WHERE key=?',key).toArray()[0];requireSba(!prior||prior.task===instanceId);if(!prior)sql.exec('INSERT INTO deployment_keys VALUES(?,?)',key,instanceId);}
      return {bound:true};
    });
  }
  instanceHolders(owner, instanceId, operationId) {
    const lane = this.inspectLane(owner, null), sql = this.ctx.storage.sql;
    if (!importedId(instanceId)) connectedTaskId(instanceId);
    if (operationId !== null) {
      connectedTaskId(operationId);
      if (lane.available || !sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deletion_claims'").toArray().length) return [];
      const deletion = sql.exec('SELECT 1 FROM deletion_claims WHERE owner=? AND instance=? AND operation=? AND finished=0', owner, instanceId, operationId);
      return deletion.toArray().length && activeTask(sql, operationId) ? [operationId] : [];
    }
    // A repair can be reserved before the owning lane has transferred from its parent.
    return (lane.blockingTaskIds ?? []).filter(id => {
      const claim = JSON.parse(sql.exec('SELECT identity FROM deployment_claims WHERE task=?', id).one().identity);
      requireSba(claim.owner === owner && claim.taskId === id && !claim.superseded);
      return (claim.instanceId ?? id) === instanceId;
    });
  }
  inspectTargets(owner, scope, keys, instanceId) {
    const { available } = this.inspectLane(owner, scope);
    if (instanceId !== null) connectedTaskId(instanceId);
    requireSba(Array.isArray(keys) && keys.length <= 289 && keys.every(k => typeof k === 'string' && k.length <= 350));
    const sql = this.ctx.storage.sql, values = JSON.stringify(keys);
    const tables = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('deployment_keys','import_keys')").toArray().map(r => r.name);
    const conflict = (tables.includes('deployment_keys') && sql.exec('SELECT 1 FROM deployment_keys WHERE key IN (SELECT value FROM json_each(?)) AND task IS NOT ? LIMIT 1', values, instanceId).toArray().length > 0) ||
      (tables.includes('import_keys') && sql.exec('SELECT 1 FROM import_keys WHERE key IN (SELECT value FROM json_each(?)) LIMIT 1', values).toArray().length > 0);
    return { available, conflict };
  }
  inspectLane(owner, scope, unclaimedTaskId = null) {
    ownerId(owner); requireSba(scope === null || (typeof scope === 'string' && scope.length <= 300));
    if (unclaimedTaskId !== null) connectedTaskId(unclaimedTaskId);
    const sql = this.ctx.storage.sql;
    const tables = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('deployment_claims','deployment_keys','deployment_lane','deployment_active')").toArray();
    if (!tables.length) return { available: true };
    requireSba(tables.filter(row => row.name !== 'deployment_active').length === 3);
    if (unclaimedTaskId !== null) requireSba(!sql.exec('SELECT 1 FROM deployment_claims WHERE task=?', unclaimedTaskId).toArray().length);
    return laneStatus(sql, owner, scope);
  }
  release(taskId){connectedTaskId(taskId);this.ctx.storage.transactionSync(()=>releaseLane(this.ctx.storage.sql,taskId));}
}
