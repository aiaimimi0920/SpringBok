const labels = { retry:'重试无写入阶段', resume:'从检查点继续', recover:'恢复部分写入', rollback:'回退至已批准版本' };
export async function inspectRecovery(state, trigger, { element, request, current, refresh }) {
  const dialog = element('dialog',undefined,'service-delete-dialog');
  dialog.dataset.dynamicDialog = 'true';
  const title = element('h2','恢复核对 · ' + state.instance.environment), rows = element('dl');
  const status = element('p','正在核对原执行器和资源版本'); status.setAttribute('role','status');
  const add = (name,value) => rows.append(element('dt',name),element('dd',value));
  const actions = element('div',undefined,'service-dialog-footer'), close = element('button','取消');
  const api = '/api/admin/deployments/', ids = {instanceId:state.instance.id,previousTaskId:state.taskId};
  let saving = false;
  const valid = () => current() && dialog.open;
  close.type='button'; close.onclick=()=>dialog.close(); actions.append(close);
  dialog.addEventListener('cancel',e=>{ if(saving)e.preventDefault(); });
  dialog.addEventListener('close',()=>{dialog.remove(); if(trigger.isConnected)trigger.focus();});
  dialog.append(title,rows,status,actions); document.body.append(dialog); dialog.showModal(); close.focus();
  async function review(mode,evidenceDigest) {
    if(!valid())return;
    actions.replaceChildren(close); status.textContent='正在生成计划';
    try {
      const {executionEnabled,...approved}=await request(api+'plan',{...ids,action:'recover',mode,evidenceDigest});
      if(!valid())return;
      const {application,operation}=approved.plan;
      add('目标版本',`v${application.manifest.version} · ${application.sourceSha}`);
      add('原任务',operation.previousTaskId); add('目标任务',approved.taskId);
      add('执行器',approved.plan.policy.github.executorSha);
      if(application.preflight)add('构建预检','#'+application.preflight.runId);
      status.textContent='将条件接管写入锁并执行所选操作，可能修改线上资源。';
      const confirm=element('button','确认'+labels[mode],'danger'); confirm.type='button';
      confirm.disabled=!executionEnabled; actions.append(confirm);
      confirm.onclick=async()=>{
        if(!valid()||saving||confirm.disabled)return;
        confirm.disabled=true;
        if(Date.now()>=approved.expiresAt){status.textContent='计划已过期';return;}
        saving=close.disabled=true;status.textContent='正在提交';
        try {
          const result=await request(api+'submit',approved);
          if(result.taskId!==approved.taskId)throw new Error();
          dialog.close();
        } catch { if(valid())status.textContent='提交未确认，请核对任务记录'; }
        finally {saving=close.disabled=false;if(current())await refresh();}
      };
    }catch{if(valid())status.textContent='恢复条件未通过，请重新核对';}
  }
  try {
    const report=await request(api+'inspect',ids);
    if(!valid())return;
    status.textContent=({RUNNING:'原执行器尚未结束',BLOCKED:'现场不满足恢复条件',RECOVERABLE:'可生成恢复计划'})[report.state];
    if(!report.evidence)return;
    add('异常阶段',report.evidence.stage);add('写入者',report.writer??'空闲');add('现场状态',report.disposition);
    for(const row of report.evidence.versions)add(row.key,row.versionDigest);
    for(const mode of report.modes){
      const button=element('button',labels[mode]);button.type='button';
      button.onclick=()=>void review(mode,report.evidence.evidenceDigest);actions.append(button);
    }
  }catch{if(valid())status.textContent='现场核对未确认';}
}
