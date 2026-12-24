const time=ms=>ms==null?'—':`${ms.toLocaleString('zh-CN')} ms`;
const rate=(n,total)=>total?`${Math.round(1000*n/total)/10}% · ${n}/${total}`:'—';

export function performancePanel(page) {
  const { $,element,request,api }=page, panel=$('service-performance'), body=panel.querySelector('div');
  let revision=0;
  function project(row){
    const article=element('article'),list=element('dl',undefined,'measurements');
    article.append(element('h3',`${row.repository} · ${row.applicationId}`),list);
    for(const [key,value] of [
      ['部署 P50',time(row.p50)],['部署 P95',time(row.p95)],['总耗时样本',row.measured],
      ['首次部署成功率',rate(row.firstSuccess,row.first)],['制品读取命中率',rate(row.hits,row.lookups)],
      ['平均恢复耗时',`${time(row.recoveryMs)} · ${row.recovered} 次`],['安全重试',`${row.retries} 次`],['最近失败或未确认',row.lastFailure??'—']
    ]){
      const item=element('div');item.append(element('dt',key),element('dd',String(value)));list.append(item);
    }
    if(row.stages.length){
      const details=element('details'),stages=element('dl');
      details.append(element('summary','阶段平均耗时'),stages);
      for(const {id,meanMs,count} of row.stages)stages.append(element('dt',id),element('dd',`${time(meanMs)} · ${count} 次`));
      article.append(details);
    }
    return article;
  }
  panel.addEventListener('toggle',async()=>{
    const token=++revision,generation=page.generation;
    const current=()=>token===revision && generation===page.generation && panel.open;
    body.replaceChildren();if(!panel.open)return;
    if(!page.session){body.textContent='会话不可用';return;}
    body.textContent='读取中…';
    try {
      const r=await request(api+'performance',{},30000);
      if(!current())return;
      const coverage=`最近 ${r.scanned}/${r.available} · 纳入 ${r.included} · 读取失败 ${r.unavailable}`;
      body.replaceChildren(element('p',coverage,'muted'),...r.projects.map(project));
    } catch(error){if(current())body.textContent=error.message;}
  });
  return ()=>{revision++;panel.open=false;body.replaceChildren();};
}
