import { connectedStub, connectedTaskId, accountStub } from './connected-store.mjs';
import { sbaRequest, canonicalSba, exactSba, requireSba, requirePlan, sbaPolicy } from './sba-control.mjs';
import { buildIdentity } from './module-plan.mjs';
import { loadArtifact } from '../sdk/builds.mjs';
import { createGithubExecutor } from '../src/sba/github.mjs';
import { recoverSbaReceipt } from '../src/sba/artifact.mjs';
import { githubSourcePack, SOURCE_CONTENT_TYPE } from '../src/sba/source.mjs';
import { createSbaOidcVerifier } from './sba-oidc.mjs';
import { sbaMachineRequest } from './sba-api.mjs';
import { signSession, sameProof } from './access.mjs';
import { deploymentAccountIds, deploymentTargets } from './deployment-contract.mjs';
import { checkDeploymentLanes, LaneConflict } from './deployment-admission.mjs';
import { continuesInstance, createsResources } from './service-preview.mjs';
import { deploymentIdentities, legacyIdentities } from './deployment-ownership.mjs';
import { parallelScope } from './deployment-lanes.mjs';
import { sbaDiagnosticHeaders } from '../src/sba/diagnostics.mjs';
import { missingDeadlineReceipt } from './late-receipt.mjs';
import { needsDispatchDiscovery } from './sba-store.mjs';
import { repairedCleanup } from '../src/sba/cleanup-repair.mjs';
import { checkpointEligible } from './deployment-checkpoints.mjs';
export const connectedEnabled=env=>env.ENABLE_CONNECTED_DEPLOYMENTS==='yes'&&!!env.CONNECTED_TASKS&&!!env.DEPLOYMENT_LOCKS;
const vaultFor=(env,owner)=>env.CONNECTIONS.get(env.CONNECTIONS.idFromName(`connections/v1/${owner}`));
import { reply } from './api-response.mjs';
const verifyOidc=createSbaOidcVerifier();
export async function verifyConfirmation(env,session,input){
  requireSba(connectedEnabled(env));exactSba(input,['taskId','draft','plan','expiresAt','confirmation']);connectedTaskId(input.taskId);
  requireSba(Number.isSafeInteger(input.expiresAt)&&input.expiresAt>Date.now()&&input.expiresAt<=Date.now()+120000&&sameProof(input.confirmation,await signSession(session,'deployment-confirm',[input.taskId,input.draft,input.plan.digest,input.expiresAt])));
}
export async function submitConnected(env,session,input){
  await verifyConfirmation(env,session,input);
  const vault=vaultFor(env,session.actor),existing=await vault.deploymentRecord(session.actor,input.taskId);
  if(existing){requireSba(existing.digest===input.plan.digest);return connectedState(env,session.actor,input.taskId);}
  const plan=await reviewSubmission(env,session,input,vault).catch(async error=>{
    // A concurrent identical submit may have reserved while revalidating or inspecting lanes.
    const race=await vault.deploymentRecord(session.actor,input.taskId);
    if(!race)throw error;
    requireSba(race.digest===input.plan.digest);return null;
  });
  if(!plan)return connectedState(env,session.actor,input.taskId);
  requireSba(input.expiresAt>Date.now());
  const reservation=await vault.reserveDeployment(session.actor,input.taskId,plan);
  if(reservation.alreadyReserved)return connectedState(env,session.actor,input.taskId);
  return executeReserved(env,session.actor,input.taskId,plan,reservation);
}
async function reviewSubmission(env,session,input,vault){
  const plan=await vault.deploymentDraft(session.actor,input.draft);
  requireSba(['preview','rehearse','destroy-preview','repair','recover','supersede'].includes(input.draft.action)&&canonicalSba(plan)===canonicalSba(input.plan));
  const accountIds=await reviewTargets(env,vault,session.actor,plan);
  // Repair/recovery transfer the parent's occupied lane; supersession has its own seal.
  if(!plan.supersedes&&!['repair','recover'].includes(plan.operation?.action))
    await checkDeploymentLanes(env,session.actor,input.taskId,plan,accountIds);
  return plan;
}
export async function reviewTargets(env,vault,owner,plan){
  const accountId=plan.accounts?.runtime.accountId??plan.resources[Object.keys(plan.resources)[0]]?.accountId??(await vault.snapshot(owner)).connections.find(r=>r.id===plan.connections.cloudflare.id)?.target;
  requireSba(/^[a-f0-9]{32}$/.test(accountId));
  // 检查最终公开配置，而非只查资源声明；这是配置冲突保护，不是对应用代码的沙箱。
  const legacy=legacyIdentities(sbaPolicy(env).configuration),observed=deploymentIdentities(plan);
  requireSba(observed.length<=256);requirePlan(observed.every(value=>!legacy.includes(value)),'resource-identity-conflict');
  return deploymentAccountIds(plan,accountId);
}
export async function executeReserved(env,owner,taskId,plan,reservation,recoveryId=null,vault=vaultFor(env,owner)){
  const accountId=reservation.accountId;
  const accountIds=reservation.accountIds??[accountId];
  try {
    await claimDeployment(env,owner,taskId,plan,accountIds);
  } catch (error) {
    if (error?.message === 'account-lane-busy') throw new LaneConflict(taskId, 'recorded');
    throw error;
  }
  if(createsResources(plan))plan=await vault.provisionDeployment(owner,taskId,plan,recoveryId);
  // Bind generated IDs as well as names before the runner can receive credentials.
  if(plan.accounts)for(const id of accountIds)await accountStub(env,id).bindCreated(owner,taskId,plan.digest,Object.values(plan.resources).filter(row=>row.accountId===id).map(row=>'identity:'+row.remoteId),plan.operation?.instanceId??taskId);
  const request=sbaRequest(plan.policy,taskId,plan.application.manifest,plan.operation??null,plan.application.executionPlan);
  const stub=connectedStub(env,taskId);await stub.initialize(owner,taskId,plan);
  const claim=await stub.begin(owner,{request,manifest:plan.application.manifest});
  if(!claim.dispatch)return {...claim.snapshot,taskId};
  const executor=createGithubExecutor(plan.policy.github,{token:env.SBA_GITHUB_TOKEN});
  const outcome=await executor.dispatch(request,plan.application.manifest);
  return {...await stub.attachRun(owner,taskId,outcome),taskId};
}
async function claimDeployment(env,owner,taskId,plan,accountIds){
  const targets=deploymentTargets(plan.application.declaration,plan.configuration);
  for(const id of accountIds){
    const resources=Object.values(plan.resources).filter(row=>row.accountId===id);
    const keys=[...new Set([...resources.flatMap(row=>plan.accounts?[row.name]:[row.remoteId,row.name]),...targets.filter(t=>!t.accountId||t.accountId===id).map(t=>t.value)].map(value=>'identity:'+value))];
    const continuation=continuesInstance(plan)?{instanceId:plan.operation.instanceId,previousTaskId:plan.operation.previousTaskId,
      ...(plan.operation.action==='update'&&plan.operation.domainMigration?{domainMigration:plan.operation.domainMigration}:{})}:null;
    const observed=deploymentIdentities(plan,id);
    if(plan.operation?.action==='recover')await accountStub(env,id).claimRecovery(owner,taskId,id,`${plan.application.repository}/${plan.policy.environment}`,keys,plan.digest,observed,continuation,plan.operation.context);
    else if(plan.operation?.action==='repair')await accountStub(env,id).claimRepair(owner,taskId,id,`${plan.application.repository}/${plan.policy.environment}`,keys,plan.digest,observed,continuation,plan.operation.context);
    else await accountStub(env,id).claim(owner,taskId,id,`${plan.application.repository}/${plan.policy.environment}`,keys,plan.digest,observed,continuation,accountIds.length===1&&parallelScope(plan)!==null);
  }
}
export async function connectedStateBundle(env,owner,taskId,reconcile=false,fallbackEntry=undefined){
  connectedTaskId(taskId);const stub=connectedStub(env,taskId);
  let bundle=await stub.fullState(owner);
  if(bundle.uninitialized){
    const entry=fallbackEntry!==undefined?fallbackEntry:await vaultFor(env,owner).deploymentRecord(owner,taskId);requireSba(entry);
    if(entry.supersededBy)return {bundle:null,publicState:{taskId,job:null,status:'superseded',supersededBy:entry.supersededBy,supersededAt:entry.supersededAt,runUrl:null}};
    return {bundle:null,publicState:{taskId,job:null,status:'preparation-unconfirmed',errorCode:entry.preparation?.errorCode??'DEPLOYMENT_PREPARATION_UNCONFIRMED',preparation:entry.preparation?{phase:entry.preparation.phase,resources:entry.preparation.resources}:null,message:'任务准备未确认，可能存在目标占用或持久状态故障。不要通过新建任务重试。',runUrl:null}};
  }
  const policy=bundle.record.plan.policy;
  if(reconcile){
    let job=bundle.job,mutated=false;
    if(needsDispatchDiscovery(job)){
      const found=await createGithubExecutor(policy.github,{token:env.SBA_GITHUB_TOKEN}).findDispatchedRun(job.request,job.manifest,bundle.attempts.map(attempt=>attempt.job.runId));
      if(found){await stub.attachRun(owner,taskId,found,job.submittedAt);bundle=await stub.fullState(owner);job=bundle.job;}
    }
    if(job?.status==='dispatched'&&job.permitId===null&&job.runId!==null){
      const executor = createGithubExecutor(policy.github, { token: env.SBA_GITHUB_TOKEN });
      const failed = await executor.inspectUnstartedRun(job.runId, job.request, job.manifest).catch(() => null);
      // A missing provider proof is not a local persistence failure. Never hide a failed state transition.
      if (failed) {
        await stub.markUnknown(owner, taskId, { runId: job.runId, status: job.status, submittedAt: job.submittedAt });
        mutated = true;
      }
    }else if(job?.status==='running'||missingDeadlineReceipt(job)){
      const outcome=await recoverSbaReceipt(policy.github,job,{token:env.SBA_GITHUB_TOKEN});
      if(outcome.status==='verified-receipt'){await stub.settle(owner,outcome.envelope);mutated=true;}
      else if(outcome.status==='unknown'&&job.status==='running'){await stub.markUnknown(owner,taskId,{runId:job.runId,status:job.status,submittedAt:job.submittedAt});mutated=true;}
    }
    if(mutated)bundle=await stub.fullState(owner);
  }
  const {record,job,snapshot,attempts,laneReleased}=bundle;
  if(!record.plan.verificationOf&&['succeeded','deployed-unverified'].includes(snapshot.job?.status)&&!laneReleased){
    const vault=vaultFor(env,owner),index=fallbackEntry!==undefined?fallbackEntry:await vault.deploymentRecord(owner,taskId);requireSba(index);
    for(const id of index.accountIds??[index.accountId])await accountStub(env,id).release(taskId);
    if((record.plan.operation?.action==='destroy-preview'||repairedCleanup(job?.request??{}))&&job?.status==='succeeded'&&record.plan.operation?.instanceId){
      await vault.markPreviewDeleted(owner,record.plan.operation.instanceId);
    }
    await stub.markLaneReleased(owner);
  }
  return {bundle,publicState:{...snapshot,attempts,taskId,runUrl:snapshot.job?.runId?`https://github.com/${policy.github.repository}/actions/runs/${snapshot.job.runId}`:null}};
}
export async function connectedState(env,owner,taskId,reconcile=false){
  return (await connectedStateBundle(env,owner,taskId,reconcile)).publicState;
}
export async function connectedMachineRouter(request,env,readBody){
  let input,bodyError;
  let phase='body',reason='rejected',sourceFailure={};
  const url=new URL(request.url),isReceipt=url.pathname==='/sba/v2/receipt';
  const isCheckpoint=url.pathname==='/sba/v2/checkpoint';
  const isHeartbeat=url.pathname==='/sba/v2/heartbeat';
  if(request.method==='POST'&&['/sba/v2/permit','/sba/v2/source','/sba/v2/receipt','/sba/v2/checkpoint','/sba/v2/heartbeat'].includes(url.pathname))try{input=await readBody(request,isReceipt?65536:2048);}catch(error){bodyError=error;}
  if(typeof input?.taskId!=='string'||!input.taskId.startsWith('dc-'))return sbaMachineRequest(request,env,async()=>{if(bodyError)throw bodyError;return input;});
  try{
    requireSba(connectedEnabled(env));
    if(isReceipt||isCheckpoint||isHeartbeat){
      exactSba(input,isHeartbeat?['taskId','requestDigest','permitId']:isCheckpoint?['taskId','requestDigest','permitId','event']:['taskId','envelope']);connectedTaskId(input.taskId);
      phase='pending';
      const stub=connectedStub(env,input.taskId),record=await stub.bootstrap(),policy=record.plan.policy;
      phase='request';
      requireSba(url.origin===policy.runnerOrigin&&!url.search&&!request.headers.has('cookie')&&!request.headers.has('origin'));
      const auth=request.headers.get('authorization');requireSba(typeof auth==='string'&&auth.startsWith('Bearer '));
      phase='oidc';
      const identity=await verifyOidc(auth.slice(7),policy,{onReject:value=>{reason=value;}});
      phase='receipt';
      if(isCheckpoint)return reply(await stub.checkpoint(identity.runId,input));
      if(isHeartbeat)return reply(await stub.heartbeat(identity.runId,input));
      requireSba(input.envelope?.runId===identity.runId);
      const summary=await stub.settle(record.owner,input.envelope);
      if(!record.plan.verificationOf&&['succeeded','deployed-unverified'].includes(summary.job?.status)){
        const vault=vaultFor(env,record.owner),index=await vault.deploymentRecord(record.owner,input.taskId);
        if(index){
          for(const id of index.accountIds??[index.accountId])await accountStub(env,id).release(input.taskId);
          if((record.plan.operation?.action==='destroy-preview'||repairedCleanup(summary.job?.request??{}))&&summary.job?.status==='succeeded'&&record.plan.operation?.instanceId){
            await vault.markPreviewDeleted(record.owner,record.plan.operation.instanceId);
          }
          await stub.markLaneReleased(record.owner);
        }
      }
      return reply({settled:true});
    }
    const artifact=url.pathname==='/sba/v2/source' && Object.hasOwn(input,'artifact');
    exactSba(input,['taskId','requestDigest',...(artifact?['artifact']:[])]);connectedTaskId(input.taskId);requireSba(typeof input.requestDigest==='string'&&/^[a-f0-9]{64}$/.test(input.requestDigest));
    phase='pending';
    const stub=connectedStub(env,input.taskId),record=await stub.bootstrap(),policy=record.plan.policy;
    phase='request';
    requireSba(url.origin===policy.runnerOrigin&&!url.search&&!request.headers.has('cookie')&&!request.headers.has('origin'));
    const auth=request.headers.get('authorization');requireSba(typeof auth==='string'&&auth.startsWith('Bearer '));
    phase='oidc';
    const identity=await verifyOidc(auth.slice(7),policy,{onReject:value=>{reason=value;}});
    phase='pending';
    const job=await stub.pending(input.taskId,input.requestDigest);
    requireSba(job.permitId===null&&['dispatching','dispatched','dispatch-unknown'].includes(job.status)&&(job.runId===null||job.runId===identity.runId));
    phase='run';
    const executor=createGithubExecutor(policy.github,{token:env.SBA_GITHUB_TOKEN});requireSba((await executor.inspectRun(identity.runId,job.request,job.manifest)).status==='pending');
    const vault=vaultFor(env,record.owner);
    if(url.pathname==='/sba/v2/source'){
      if(artifact){
        const row=job.request.executionPlan?.artifacts.find(m=>m.id===input.artifact);
        requireSba(row && !job.request.executionPlan.skip.includes(row.id));
        let bytes;
        try { bytes=await loadArtifact(env.SBA_BUILDS,buildIdentity(record.plan.application),row.id); }
        finally { await stub.artifactObservation(input.taskId,input.requestDigest,identity.runId,row.id,!!bytes); }
        return new Response(bytes,{headers:{'content-type':'application/octet-stream','cache-control':'no-store','x-content-type-options':'nosniff'}});
      }
      phase='secrets';
      const token=await vault.deploymentCredential(record.owner,record.plan.verificationOf??input.taskId,'github');
      phase='source';
      const bytes=await githubSourcePack(job.request.repository,job.request.sourceSha,token,{onFailure:value=>{sourceFailure=value;reason=value.reason;}});
      return new Response(bytes,{headers:{'content-type':SOURCE_CONTENT_TYPE,'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'}});
    }
    phase='secrets';
    const mapping=record.plan.credentials??{CLOUDFLARE_API_TOKEN:'cloudflare'};
    requireSba(canonicalSba([...policy.secretNames].sort())===canonicalSba(Object.keys(mapping).sort()));
    const secrets={};for(const name of policy.secretNames)secrets[name]=record.plan.verificationOf?'verification-not-applicable':await vault.deploymentCredential(record.owner,input.taskId,mapping[name]);
    phase='permit';
    const permit=await stub.permit(input.taskId,input.requestDigest,identity.runId);
    return reply({...permit,secrets,receiptEndpoint:`${policy.runnerOrigin}/sba/v2/receipt`,
      ...(checkpointEligible(permit.request)?{checkpointEndpoint:`${policy.runnerOrigin}/sba/v2/checkpoint`,heartbeatEndpoint:`${policy.runnerOrigin}/sba/v2/heartbeat`}:{})});
  }catch{
    const response=reply({error:'SBA_PERMIT_DENIED'},403);
    for(const [key,value] of Object.entries(sbaDiagnosticHeaders({phase,reason,...sourceFailure})))response.headers.set(key,value);
    return response;
  }
}
