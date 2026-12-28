import { connectionsEnabled } from './connections-api.mjs';
import { sbaEnabled, exactSba, deploymentPlanErrors } from './sba-control.mjs';
import { signSession, sameProof } from './access.mjs';
import { connectedEnabled, submitConnected, connectedState } from './connected-api.mjs';
import { LaneConflict } from './deployment-admission.mjs';
import { queueRequest } from './deployment-queue.mjs';
import { deploymentHealth } from './deployment-health.mjs';
import { serviceIndex, serviceState } from './service-api.mjs';
import { serviceImportRequest } from './service-import-api.mjs';
import { serviceDeletionRequest } from './service-deletion-api.mjs';
import { serviceRetirementRequest } from './service-retirement-api.mjs';
import { domainPlanErrors } from './deployment-domains.mjs';
import { emailPlanErrors } from './deployment-email-routing.mjs';
import { startServiceVerification } from './service-verification.mjs';
import { preparationRecoveryRequest } from './preparation-recovery.mjs';
import { restartUpdateRequest } from './unstarted-update-recovery.mjs';
import { automationDeploymentRequest } from './automation-deployment.mjs';
import { serviceObservationRequest } from './service-observation-api.mjs';
import { inspectService } from './service-recovery.mjs';
import { preflightRule } from './deployment-preflight.mjs';
import { performanceReport } from './performance.mjs';
import { connectedStub } from './connected-store.mjs';
import { requireSba } from './sba-control.mjs';
const reply=(body,status=200)=>Response.json(body,{status,headers:{'cache-control':'no-store','x-content-type-options':'nosniff'}});
export const deploymentActions = Object.freeze([
  'queue', 'queue-list', 'queue-cancel',
  'plan', 'submit', 'state', 'reconcile', 'catalog', 'versions', 'application', 'service-state', 'verify', 'inspect', 'preflight','performance',
  'resume-plan', 'resume-submit', 'restart-plan', 'restart-submit', 'import-preview', 'import-submit',
  'delete-plan', 'delete-submit', 'delete-reconcile', 'retire-plan', 'retire-submit', 'observe-plan', 'observe-submit',
]);
export async function adminDeploymentRequest(request,env,session,readBody){
  if(session.automation&&!session.automation.deployment)return reply({error:'access-denied'},403);
  if(!connectionsEnabled(env)||!sbaEnabled(env))return reply({error:'deployment-disabled'},503);
  const url=new URL(request.url);
  const vault=env.CONNECTIONS.get(env.CONNECTIONS.idFromName(`connections/v1/${session.actor}`));
  if(request.method==='GET'&&url.pathname==='/api/admin/deployments'){
    try{return reply({tasks:await vault.deploymentSummaries(session.actor),executionEnabled:connectedEnabled(env)});}catch{return reply({error:'deployment-index-unavailable'},409);}
  }
  if(request.method==='GET'&&url.pathname==='/api/admin/deployments/services'){
    try{
      const queue=session.apiKey||session.automation?[]:await vault.queueRows(session.actor);
      return reply({services:await serviceIndex(vault,session.actor),executionEnabled:connectedEnabled(env),...(queue.length?{queue}:{})});
    }catch{return reply({error:'service-index-unavailable'},409);}
  }
  if(request.method!=='POST'||!['cancel-unstarted',...deploymentActions].some(route=>url.pathname==='/api/admin/deployments/'+route))return reply({error:'unknown-route'},404);
  if(request.headers.get('origin')!==session.origin||!sameProof(request.headers.get('x-csrf-token'),await signSession(session,'csrf',null)))return reply({error:'refresh-session'},403);
  try{
    const input=await readBody(request,131072);
    if(session.automation){
      requireSba(!Object.hasOwn(input,'healthCheck'));
      const route=url.pathname.split('/').at(-1),result=await automationDeploymentRequest(env,session,route,input);
      if(route!=='plan')return reply(result);
      const expiresAt=Date.now()+120000,taskId='dc-'+crypto.randomUUID().replaceAll('-','');
      return reply({taskId,...result,expiresAt,confirmation:await signSession(session,'deployment-confirm',[taskId,result.draft,result.plan.digest,expiresAt]),executionEnabled:connectedEnabled(env)});
    }
    if(url.pathname.endsWith('/cancel-unstarted'))return reply({error:'access-denied'},403);
    if(url.pathname.includes('/deployments/queue'))return reply(await queueRequest(env,vault,session,url.pathname.split('/').at(-1),input));
    if(url.pathname.endsWith('/performance')){
      exactSba(input,[]);requireSba(connectedEnabled(env));
      return reply(await performanceReport(await vault.deploymentSummaries(session.actor,true),
        taskId=>connectedStub(env,taskId).performanceSample(session.actor)));
    }
    if(url.pathname.endsWith('/inspect')) {
      exactSba(input,['instanceId','previousTaskId']);
      requireSba(connectedEnabled(env) && await vault.activeServiceHead(session.actor,input.previousTaskId) === input.instanceId);
      return reply((await inspectService(env,session.actor,input.instanceId,input.previousTaskId)).report);
    }
    if (['observe-plan','observe-submit'].some(route => url.pathname.endsWith('/' + route))) return reply(await serviceObservationRequest(env, vault, session, url.pathname.split('/').at(-1), input));
    if (['retire-plan','retire-submit'].some(route => url.pathname.endsWith('/' + route))) return reply(await serviceRetirementRequest(env, vault, session, url.pathname.split('/').at(-1), input));
    if (['restart-plan','restart-submit'].some(route => url.pathname.endsWith('/' + route))) return reply(await restartUpdateRequest(env,vault,session,url.pathname.split('/').at(-1),input));
    if (['resume-plan','resume-submit'].some(route => url.pathname.endsWith('/' + route))) return reply(await preparationRecoveryRequest(env,vault,session,url.pathname.split('/').at(-1),input));
    if(url.pathname.endsWith('/verify')){if(!connectedEnabled(env))return reply({error:'deployment-disabled'},503);return reply(await startServiceVerification(env,vault,session.actor,input));}
    if (['delete-plan','delete-submit','delete-reconcile'].some(route => url.pathname.endsWith('/' + route))) return reply(await serviceDeletionRequest(env, vault, session, url.pathname.split('/').at(-1), input));
    if (['import-preview','import-submit'].some(route => url.pathname.endsWith('/' + route))) return reply(await serviceImportRequest(env, session, url.pathname.split('/').at(-1), input));
    if(url.pathname.endsWith('/preflight'))return reply(await vault.ensurePreflight(session.actor,input));
    if(['catalog','versions','application'].some(route=>url.pathname.endsWith('/'+route))){
      const result=await vault.serviceCatalog(session.actor,url.pathname.split('/').at(-1),input);
      if(result.status==='ready' && env.ENABLE_SBA_PREFLIGHT_DISPATCH==='yes' && preflightRule(env.SBA_PREFLIGHT_POLICY,result.repository))result.ensurePreflight=true;
      return reply(result);
    }
    if(url.pathname.endsWith('/service-state'))return reply(await serviceState(env,vault,session.actor,input));
    if(url.pathname.endsWith('/submit'))return reply(await submitConnected(env,session,input));
    if(url.pathname.endsWith('/state')||url.pathname.endsWith('/reconcile')){exactSba(input,['taskId']);return reply(await connectedState(env,session.actor,input.taskId,url.pathname.endsWith('/reconcile')));}
    const check=Object.hasOwn(input,'healthCheck');
    if(check)requireSba(!session.apiKey && input.action==='preview' && input.healthCheck===true);
    const draft=check?{...input}:input;
    if(check)delete draft.healthCheck;
    const result=await vault.deploymentDraft(session.actor,draft);
    if(input.action==='application')return reply(result);
    const checks=check?await deploymentHealth(env,vault,session.actor,result):null;
    const expiresAt=Date.now()+120000,taskId='dc-'+crypto.randomUUID().replaceAll('-','');
    const confirmation=checks?.blocked?null:await signSession(session,'deployment-confirm',[taskId,draft,result.digest,expiresAt]);
    return reply({taskId,draft,plan:result,expiresAt,confirmation,executionEnabled:connectedEnabled(env),...(checks?{checks}:{})});
  }catch(error){
    if(error instanceof LaneConflict)return reply(error.response(session),409);
    const raw=error?.message,isPlanOrSubmit=['/plan','/submit','/resume-plan','/resume-submit'].some(s=>url.pathname.endsWith(s));
    const mapped=isPlanOrSubmit&&['missing connection','connection unavailable'].includes(raw)?'connection-unavailable':raw;
    const allowed=[...domainPlanErrors,...emailPlanErrors,...(isPlanOrSubmit?deploymentPlanErrors:[])];
    return reply({error:allowed.includes(mapped)?mapped:'deployment-plan-rejected-check-source-resources-and-public-configuration'},409);
  }
}
