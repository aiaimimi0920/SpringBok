export async function observeService(state, trigger, { element, request, refresh, current }) {
  const dialog = element('dialog', undefined, 'service-delete-dialog');
  dialog.dataset.dynamicDialog = 'true';
  const title = element('h2', '现场版本登记 · ' + state.instance.environment), rows = element('dl');
  const message = element('p', '正在核对活跃 Worker 与资源绑定'); message.setAttribute('role', 'status');
  const actions = element('div', undefined, 'service-dialog-footer');
  const close = element('button', '取消'), submit = element('button', '确认登记');
  close.type = submit.type = 'button'; submit.disabled = true;
  actions.append(close, submit); dialog.append(title, rows, message, actions); document.body.append(dialog);
  let saving = false, review;
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  dialog.addEventListener('close', () => { dialog.remove(); if (trigger.isConnected) trigger.focus(); });
  submit.addEventListener('click', async () => {
    if (!review || saving || !current()) return;
    if (Date.now() >= review.expiresAt) { submit.disabled = true; message.textContent = '确认已过期，请重新核对'; return; }
    saving = true; submit.disabled = close.disabled = true; message.textContent = '正在登记';
    try {
      const result = await request('/api/admin/deployments/observe-submit', review);
      if (result.status !== 'runtime-observed') throw new Error('observation unconfirmed');
      dialog.close();
    } catch { if (dialog.open) message.textContent = '登记未确认，请刷新后重新核对'; }
    finally { saving = false; close.disabled = false; if (current()) await refresh(); }
  });
  dialog.showModal(); close.focus();
  try {
    review = await request('/api/admin/deployments/observe-plan', { instanceId: state.instance.id, previousTaskId: state.taskId });
    if (!dialog.open || !current()) { if (dialog.open) dialog.close(); return; }
    for (const [label, value] of [['关联目标', `v${review.plan.requestedVersion} · ${review.plan.requestedSourceSha}`],
      ...review.plan.components.map(row => [row.name, row.versionId])]) rows.append(element('dt', label), element('dd', value));
    message.textContent = '仅登记现场，历史数据保全仍未确认。'; submit.disabled = false;
  } catch { if (dialog.open) message.textContent = '现场版本或资源绑定未能核对'; }
}
