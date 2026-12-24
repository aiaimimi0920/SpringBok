import { lstat,writeFile,rename,realpath } from 'node:fs/promises';
import { regularBytes } from '../src/sba/regular-file.mjs';
import { join,resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validateManifest,validateRequest,validateResult } from '../src/sba/contract.mjs';
import { validateCheckpoint } from '../src/sba/checkpoint.mjs';
import { hashBytes,prepareModules } from '../src/sba/pipeline.mjs';

const ensure=ok=>{if(!ok)throw new Error('SBA_SDK_REJECTED');};
const bytes=text=>new TextEncoder().encode(text);
const now=()=>Math.floor(performance.now());

async function mailbox(directory,event,signal) {
  const path=join(directory,`checkpoint-${event.sequence}`), json=JSON.stringify(event);
  ensure(Buffer.byteLength(json)<=1536);
  await writeFile(path+'.tmp',json,{flag:'wx',mode:0o600});
  await rename(path+'.tmp',path+'.json');
  const until=AbortSignal.any([signal,AbortSignal.timeout(20000)]);
  for(;;){
    try {
      const file=await lstat(path+'.ack');
      ensure(file.isFile() && file.size===0 && file.nlink===1);return;
    } catch(error){if(error.code!=='ENOENT')throw error;}
    await delay(50,undefined,{signal:until});
  }
}

function sameVersions(a,b) {
  return Array.isArray(a) && a.length===b.length && a.every((m,i)=>m.key===b[i].key && m.versionDigest===b[i].versionDigest);
}

// Each writer declares a read-only before/after probe. A provider exception is
// never a proof that the write did not happen. No retries or raw exception text.
export async function executeApplication({manifest,request,environment,checkpoint,adapter}) {
  const app=validateManifest(manifest), input=validateRequest(request,app);
  ensure(app.schemaVersion===3);
  const {taskId,action,sourceSha,applicationVersion,context,executionPlan}=input;
  const base={schemaVersion:3,taskId,action,sourceSha,applicationVersion};
  const start=now(), budget=app.actions[action].timeoutSeconds*1000;
  const signal=AbortSignal.timeout(budget-Math.min(1500,Math.floor(budget/5)));
  const secretNames=action==='repair'?app.repairs.find(m=>m.id===context.repairId).secretNames:app.secrets;
  const common={request:structuredClone(input),signal,remainingMs:()=>Math.max(0,budget-(now()-start)),
    secret:name=>{ensure(secretNames.includes(name) && typeof environment[name]==='string' && environment[name]);return environment[name];}};
  const stages=[],journal=[];
  let providerCode;
  let effects='NONE',current='sdk-setup',since=start,phase='setup',openWrite=false;
  async function record(status,impact,resources){
    if(!checkpoint){ensure(impact==='NONE');return;}
    phase='checkpoint';
    const event=validateCheckpoint({sequence:journal.length+1,id:current,status,effects:impact,resources:structuredClone(resources)},journal);
    await checkpoint(event,signal);journal.push(event);
  }
  function enter(name,kind){current=name;phase=kind;since=now();signal.throwIfAborted();}
  function completed(impact){
    stages.push({id:current,status:'succeeded',effects:impact,durationMs:now()-since});
    if(impact==='COMMITTED')effects=impact;
  }
  try {
    const definition=action==='recover'?adapter.recovery?.[context.mode]:adapter[action];
    ensure(definition && typeof definition.verify==='function');
    if(action==='recover') {
      enter('sdk-reconcile','reconcile');
      const observation=await definition.reconcile(common);
      ensure(observation.writer===taskId && sameVersions(observation.versions,context.versions));
      completed('NONE');
    }
    // Snapshot only fixed, adapter-declared classifications. Never propagate
    // thrown text or arbitrary properties of a provider error into a receipt.
    const codes=definition.writeFailureCodes??[];
    ensure(Array.isArray(codes) && codes.length<=64 && codes.every(c=>typeof c==='string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(c)));
    const allowed=new Set(codes);
    let reported;
    const unconfirmed=code=>{ensure(allowed.has(code));reported={code,error:new Error('SBA_SDK_WRITE_UNCONFIRMED')};throw reported.error;};
    let steps=definition.steps;
    if(executionPlan){
      enter('sdk-prepare','build');
      const outputs=await prepareModules(app.pipeline,executionPlan.skip,async(m,prior)=>{
        let artifact=null;
        if(m.kind!=='data'){
          const row=executionPlan.artifacts.find(a=>a.id===m.id);
          artifact=await regularBytes(join(environment.SBA_BUILD_DIR,`module-${m.id}`),row.size);
          ensure(artifact.length===row.size && await hashBytes(artifact)===row.sha256);
        }
        const args={module:m,artifact,prior,signal,request:structuredClone(input)};
        return definition.prepare?definition.prepare(args):artifact;
      },signal);
      completed('NONE');enter('sdk-plan','reconcile');
      ensure(await definition.validatePlan(common)===true);completed('NONE');
      const publish=app.pipeline.modules.filter(m=>!executionPlan.skip.includes(m.id)).map(m=>({
        id:`publish-${m.id}`,probe:ctx=>definition.probe(ctx,m),run:ctx=>definition.publish(ctx,m,outputs.get(m.id))
      }));
      steps=[...(definition.before??[]),...publish,...(definition.after??[])];
    }
    enter('sdk-setup','setup');
    ensure(Array.isArray(steps) && steps.length<=28 && new Set(steps.map(s=>s.id)).size===steps.length);
    for(const step of steps)ensure(typeof step.id==='string' && /^[a-z][a-z0-9-]{1,62}$/.test(step.id) && !step.id.startsWith('sdk-') &&
      typeof step.run==='function' && (typeof step.probe==='function' || step.readOnly===true));
    if(action==='recover' && ['retry','resume'].includes(context.mode)){
      ensure(steps[context.completed.length]?.id===context.stage && context.completed.every((id,i)=>steps[i].id===id));
      for(const id of context.completed)stages.push({id,status:'skipped',effects:'NONE',durationMs:0});
      steps=steps.slice(context.completed.length);
    }
    for(const step of steps){
      enter(step.id,'probe');
      const writes=typeof step.probe==='function';
      ensure(!writes || (action!=='verify' && checkpoint));
      const parent=action==='recover' && ['retry','resume'].includes(context.mode)?context.parentTaskId:taskId;
      const ctx={...common,operationId:await hashBytes(bytes(JSON.stringify([input.repository,parent,sourceSha,current])))};
      const before=writes?structuredClone(await step.probe(ctx)):[];
      await record('started',writes?'POSSIBLE':'NONE',before);
      signal.throwIfAborted();phase='execute';openWrite=writes;
      try {
        reported=undefined;
        await step.run(writes?{...ctx,unconfirmed}:ctx);signal.throwIfAborted();
      } catch(error) {
        await record(writes?'unknown':'failed',writes?'POSSIBLE':'NONE',before);
        if(writes && reported && error===reported.error && !signal.aborted)providerCode=reported.code;
        phase='execute';throw error;
      }
      const after=writes?await step.probe(ctx):[];
      await record('succeeded',writes?'COMMITTED':'NONE',after);
      openWrite=false;completed(writes?'COMMITTED':'NONE');
    }
    enter('sdk-verify','verify');
    const {checks,lifecycle}=await definition.verify(common);signal.throwIfAborted();
    const passed=[...stages,{id:current,status:'succeeded',effects:'NONE',durationMs:now()-since}];
    return validateResult({...base,status:'succeeded',checks,...(lifecycle?{lifecycle}:{}),diagnostics:{durationMs:now()-start,stages:passed}},input);
  } catch {
    const uncertain=openWrite || phase==='checkpoint' || action==='recover' || signal.aborted;
    const status=uncertain?'unknown':'failed', impact=openWrite?'POSSIBLE':'NONE';
    stages.push({id:current,status,effects:impact,durationMs:now()-since});
    const category=openWrite?'WRITE_UNCONFIRMED':uncertain?'EXECUTION_UNCONFIRMED':phase==='build'?'BUILD_FAILURE':
      phase==='verify'?'VERIFICATION_FAILURE':'PROVIDER_FAILURE';
    const retryable=!uncertain && phase==='execute' && effects==='NONE';
    const recovery=retryable?'RETRY_AFTER_REVIEW':phase==='build' && !uncertain?'NEW_BUILD_REQUIRED':'RECONCILE_REQUIRED';
    const errorCode=phase==='setup'?'SDK_SETUP_INVALID':`SDK_${category}`;
    return validateResult({...base,status,checks:[],errorCode,diagnostics:{durationMs:now()-start,stages,
      failedStep:current,category,effects:openWrite?'POSSIBLE':effects,recovery,retryable,...(providerCode?{providerCode}:{})}},input);
  }
}

// OIDC and the one-use permit remain in the trusted parent, never in the SDK.
export async function runApplication(adapter) {
  try {
    const env=process.env,[a,input,b,output,...extra]=process.argv.slice(2);
    ensure(env.SBA_EXECUTE==='1' && a==='-RequestPath' && b==='-ResultPath' && !extra.length &&
      input===join(env.RUNNER_TEMP,'request.json') && output===join(env.RUNNER_TEMP,'application-result.json') && await realpath(input)===input);
    const raw=await regularBytes(input,49152);
    ensure(await hashBytes(raw)===env.SBA_INPUT_DIGEST);
    const manifest=JSON.parse((await regularBytes(resolve('.sba','manifest.json'),65536)).toString('utf8'));
    const result=await executeApplication({manifest,request:JSON.parse(raw.toString('utf8')),adapter,environment:env,
      checkpoint:env.SBA_CHECKPOINT_DIR?(event,signal)=>mailbox(env.SBA_CHECKPOINT_DIR,event,signal):null});
    await writeFile(output+'.tmp',JSON.stringify(result),{flag:'wx',mode:0o600});
    await rename(output+'.tmp',output);
    return result.status;
  } catch { throw new Error('SBA_SDK_UNCONFIRMED'); }
}
