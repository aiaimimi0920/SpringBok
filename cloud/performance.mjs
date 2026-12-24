export function readTiming(sql,job,late) {
  const tables=new Set(sql.exec("SELECT name FROM sqlite_master WHERE name IN ('receipt_time','artifact_reads')").toArray().map(r=>r.name));
  const receivedAt=late??(job.result && tables.has('receipt_time')?
    sql.exec('SELECT received FROM receipt_time WHERE digest=?',job.requestDigest).toArray()[0]?.received:null)??null;
  const reads=tables.has('artifact_reads')?sql.exec('SELECT hit FROM artifact_reads WHERE run=?',job.runId).toArray():[];
  return {receivedAt,totalMs:Number.isSafeInteger(receivedAt) && receivedAt>=job.submittedAt?receivedAt-job.submittedAt:null,
    hits:reads.filter(row=>row.hit===1).length,lookups:reads.length};
}

export function performanceSample(job,timing,plan,attempts) {
  const {action,repository,applicationId,context}=job.request;
  if(plan.previewOf || plan.verificationOf || !['deploy','update','repair','recover'].includes(action))return null;
  const d=job.result?.diagnostics;
  return {repository,applicationId,action,status:job.status,mode:action==='recover'?context.mode:null,
    restarted:attempts.length>0,permitted:!!job.permitId,...timing,error:job.errorCode??d?.category??null,
    stages:(d?.stages??[]).filter(s=>s.status!=='skipped').map(s=>[s.id,s.durationMs]),runner:d?.runner??null};
}

const average=nums=>nums.length?Math.round(nums.reduce((a,b)=>a+b,0)/nums.length):null;
function aggregate(rows){
  const deployments=rows.filter(s=>['deploy','update'].includes(s.action));
  const first=deployments.filter(s=>s.action==='deploy' && ['unknown','failed','succeeded','deployed-unverified'].includes(s.status));
  const times=deployments.map(s=>s.totalMs).filter(Number.isSafeInteger).sort((a,b)=>a-b);
  const quantile=q=>times[Math.ceil(times.length*q)-1]??null;
  const recovered=rows.filter(s=>['repair','recover'].includes(s.action) && s.status==='succeeded' && s.totalMs!==null);
  const stages=new Map();
  function add(key,ms){
    if(!Number.isSafeInteger(ms))return;
    if(!stages.has(key))stages.set(key,[]);
    stages.get(key).push(ms);
  }
  for(const row of deployments){
    add('Runner / checkout',row.runner?.checkoutMs);add('Runner / artifacts',row.runner?.artifactsMs);
    for(const [id,ms] of row.stages)add(id,ms);
  }
  const last=rows.find(s=>['unknown','failed'].includes(s.status));
  return {repository:rows[0].repository,applicationId:rows[0].applicationId,count:rows.length,measured:times.length,
    p50:quantile(.5),p95:quantile(.95),first:first.length,firstSuccess:first.filter(s=>s.status==='succeeded' && !s.restarted).length,
    hits:rows.reduce((n,s)=>n+s.hits,0),lookups:rows.reduce((n,s)=>n+s.lookups,0),
    retries:rows.filter(s=>s.mode==='retry' && s.permitted).length,recovered:recovered.length,recoveryMs:average(recovered.map(s=>s.totalMs)),
    lastFailure:last?.error??last?.status??null,stages:[...stages].map(([id,t])=>({id,count:t.length,meanMs:average(t)}))};
}

export async function performanceReport({tasks:recent,available},sample) {
  const groups=new Map();
  let unavailable=0, included=0;
  for(let i=0;i<recent.length;i+=4){
    const results=await Promise.allSettled(recent.slice(i,i+4).map(async ({taskId})=>sample(taskId)));
    for(const result of results){
      if(result.status==='rejected'){unavailable++;continue;}
      const row=result.value;if(!row)continue;
      const key=`${row.repository.toLowerCase()}/${row.applicationId}`;
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(row);included++;
    }
  }
  return {scanned:recent.length,available,included,unavailable,projects:[...groups.values()].map(aggregate)};
}
