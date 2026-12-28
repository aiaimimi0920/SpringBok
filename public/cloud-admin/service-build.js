export async function ensurePreflight({github,repository,sourceSha},request,api,current,notice) {
  const result=await request(api+'preflight',{github,repository,sourceSha});
  if(!current())return false;
  if(result.status==='passed')return true;
  const labels={dispatched:'预检已派发',pending:'预检中',failed:'预检失败'};
  notice(`${labels[result.status]??'预检派发未确认'}${result.runId?' · #'+result.runId:''}`,
    ['dispatched','pending'].includes(result.status)?'info':'error');
  return false;
}

export function showPreflight(details,plan,checks) {
  const add=(key,value,tone)=>{
    const dt=document.createElement('dt'),dd=document.createElement('dd');
    if(tone)dd.dataset.tone=tone;
    dt.textContent=key;dd.textContent=value;details.append(dt,dd);
  };
  if(checks){
    const labels={readable:'可读取',unconfirmed:'未确认',clear:'无冲突',conflict:'存在冲突',busy:'繁忙',free:'空闲',
      'not-required':'无需证明',passed:'预检通过',artifacts:'制品索引已核验',ready:'工作流已启用 · 版本匹配',disabled:'已停用',mismatch:'版本或身份不符'};
    function status(name,value){
      const tone=['conflict','unconfirmed','mismatch','disabled'].includes(value)?'error':value==='busy'?'warning':null;
      add(name,labels[value]??'未确认',tone);
    }
    for(const {role,status:value} of checks.connections)status(role==='github'?'GitHub':role==='cloudflare'?'Cloudflare':role,value);
    add('写入权限','未实测');status('资源归属',checks.resources);status('构建证明',checks.build);
    status('执行器',checks.executor);status('部署通道',checks.lane);
  }
  const {preflight,executionPlan}=plan.application;
  if(preflight)add('构建预检',`通过 · #${preflight.runId}`);
  if(executionPlan && (!plan.operation || plan.operation.action==='update'))for(const m of plan.application.manifest.pipeline.modules){
    const verb=executionPlan.skip.includes(m.id)?'已核验 · 跳过':m.kind==='data'?'现场刷新':'复用构建 · 发布';
    add(m.id,`${m.version} · ${verb}`);
  }
}
