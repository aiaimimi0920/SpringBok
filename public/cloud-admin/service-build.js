export async function ensurePreflight({github,repository,sourceSha},request,api,current,notice) {
  const result=await request(api+'preflight',{github,repository,sourceSha});
  if(!current())return false;
  if(result.status==='passed')return true;
  const labels={dispatched:'预检已派发',pending:'预检中',failed:'预检失败'};
  notice(`${labels[result.status]??'预检派发未确认'}${result.runId?' · #'+result.runId:''}`,
    ['dispatched','pending'].includes(result.status)?'info':'error');
  return false;
}

export function showPreflight(details,plan) {
  const add=(key,value)=>{
    const dt=document.createElement('dt'),dd=document.createElement('dd');
    dt.textContent=key;dd.textContent=value;details.append(dt,dd);
  };
  const {preflight,executionPlan}=plan.application;
  if(preflight)add('构建预检',`通过 · #${preflight.runId}`);
  if(executionPlan && (!plan.operation || plan.operation.action==='update'))for(const m of plan.application.manifest.pipeline.modules){
    const verb=executionPlan.skip.includes(m.id)?'已核验 · 跳过':m.kind==='data'?'现场刷新':'复用构建 · 发布';
    add(m.id,`${m.version} · ${verb}`);
  }
}
