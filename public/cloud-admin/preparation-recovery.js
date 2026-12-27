const restartLabels = { deploy: '重新派发', update: '恢复升级', preview: '恢复预升级', 'destroy-preview': '恢复清理', repair: '恢复修复' };
export function restartLabel(state) {
  return restartLabels[state?.instance?.action] ?? '重新派发';
}

export function supersedeUpdate(state, trigger, { element, request, refresh, notice, current }) {
  const dialog = element('dialog', undefined, 'service-dialog'); dialog.dataset.dynamicDialog = 'true';
  dialog.setAttribute('aria-label', '替换升级');
  const field = element('label', '目标提交 SHA'), sha = element('input');
  sha.autocomplete = 'off'; sha.spellcheck = false; sha.autofocus = true; field.append(sha);
  const details = element('dl'), message = element('p'); message.setAttribute('role', 'status');
  const actions = element('div', undefined, 'service-dialog-footer');
  const cancel = element('button', '取消'), review = element('button', '核对版本', 'primary');
  const submit = element('button', '确认替换并升级', 'danger');
  actions.append(cancel, review); review.disabled = true;
  dialog.append(element('h2', '替换升级'), field, details, message, actions);
  let body = null, submitting = false;
  cancel.onclick = () => { if (!submitting) dialog.close(); };
  dialog.oncancel = event => { if (submitting) event.preventDefault(); };
  dialog.onclose = () => {
    dialog.remove();
    if (!current()) return;
    const target = trigger.isConnected ? trigger : document.querySelector(`[data-focus-key="${CSS.escape(trigger.dataset.focusKey)}"]`);
    if (target) { target.disabled = false; target.focus({ preventScroll: true }); }
  };
  sha.oninput = () => { review.disabled = !/^[a-f0-9]{40}$/.test(sha.value.trim()); message.textContent = ''; };
  review.onclick = async () => {
    if (review.disabled || !current() || !dialog.open) return;
    sha.disabled = review.disabled = true; message.textContent = '正在核对…';
    try {
      const draft = { action: 'supersede', instanceId: state.instance.id, previousTaskId: state.taskId, sourceSha: sha.value.trim() };
      const { executionEnabled, ...result } = await request('/api/admin/deployments/plan', draft);
      if (!current() || !dialog.open) { dialog.close(); return; }
      const { plan } = result;
      if (!executionEnabled || plan.supersedes.taskId !== state.taskId || plan.application.sourceSha !== draft.sourceSha ||
          plan.operation.instanceId !== draft.instanceId || plan.operation.previousTaskId !== state.instance.parentTaskId) throw new Error('任务已变更或执行不可用');
      for (const [name, value] of [['已部署', plan.operation.previous.applicationVersion], ['跳过', plan.supersedes.application.version],
        ['目标', plan.application.manifest.version + ' · ' + plan.application.sourceSha], ['原任务', state.taskId], ['新任务', result.taskId],
        ['来源', plan.application.repository], ['环境', plan.policy.environment], ['资源', Object.values(plan.resources).map(row => row.name).join('、') || '—'],
        ['预检', plan.application.preflight?.runId ?? '—']]) details.append(element('dt', name), element('dd', String(value)));
      body = result; field.hidden = true; review.replaceWith(submit);
      message.textContent = '确认后原任务将无法恢复，新版本将直接升级当前实例。'; cancel.focus();
    } catch (error) {
      if (!current() || !dialog.open) { dialog.close(); return; }
      message.textContent = error.message; sha.disabled = review.disabled = false; sha.focus();
    }
  };
  submit.onclick = async () => {
    if (submitting || !body || !current() || !dialog.open) return;
    submitting = submit.disabled = cancel.disabled = true; message.textContent = '正在提交…';
    try { await request('/api/admin/deployments/submit', body); if (current()) notice(''); }
    catch (error) { if (current()) notice(error.reservation ? error.message : '替换结果未确认，请核对实例任务状态。', 'error'); }
    finally { dialog.close(); if (current()) await refresh(); }
  };
  document.body.append(dialog); dialog.showModal();
}

export async function resumePreparation(state, trigger, { request, refresh, notice, current }, restart = false) {
  const title = restart ? restartLabel(state) : '继续部署', route = restart ? 'restart' : 'resume';
  const dialog = document.createElement('dialog'); dialog.className = 'service-dialog'; dialog.dataset.dynamicDialog = 'true';
  dialog.setAttribute('aria-label', title);
  const heading = document.createElement('h2'); heading.textContent = title;
  const details = document.createElement('dl'), message = document.createElement('p'); message.setAttribute('role', 'status'); message.setAttribute('aria-live', 'polite');
  const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = '取消';
  const submit = document.createElement('button'); submit.type = 'button'; submit.className = 'primary'; submit.textContent = '确认' + title; submit.disabled = true;
  const actions = document.createElement('div'); actions.className = 'service-dialog-footer'; actions.append(cancel, submit);
  dialog.append(heading, details, message, actions); document.body.append(dialog); dialog.showModal();
  let busy = false, plan = null;
  cancel.addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { dialog.remove(); if (trigger.isConnected && current()) { trigger.disabled = false; trigger.focus(); } });
  message.textContent = '正在核对原任务…';
  try {
    plan = await request('/api/admin/deployments/' + route + '-plan', { taskId: state.taskId });
    if (!current() || !dialog.open) { dialog.close(); return; }
    for (const [label, value] of [['任务', plan.taskId], ['版本', plan.instance.application.version + ' · ' + plan.instance.application.sourceSha], ['环境', plan.instance.environment], ['资源', Object.values(plan.instance.resources).map(row => row.kind + ' · ' + row.name).join('、')]]) {
      const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = label; dd.textContent = value; details.append(dt, dd);
    }
    message.textContent = restart ? '原任务未领取执行许可。确认后将重新派发一次，版本与配置不变。' : state.instance?.action === 'update' ? '将继续未启动的原升级任务，版本、资源与配置保持不变。' : '将继续原任务，创建所列服务资源并执行固定版本。';
    submit.disabled = false;
  } catch (error) { message.textContent = error.message; }
  submit.addEventListener('click', async () => {
    if (busy || !plan || !current()) return;
    busy = true; submit.disabled = true; cancel.disabled = true; message.textContent = `正在${title}…`;
    const { instance, ...body } = plan;
    try { await request('/api/admin/deployments/' + route + '-submit', body); if (current()) notice(''); }
    catch (error) { if (current()) notice(error.reservation ? error.message : `${title}未确认，请查看原任务状态；不要新建任务重试。`, 'error'); }
    finally { dialog.close(); if (current()) await refresh(); }
  });
}
