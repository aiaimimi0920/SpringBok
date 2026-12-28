export function offerQueue(ticket, submit) {
  const review = document.getElementById('service-review');
  if (ticket.draft?.action !== 'preview' || review.querySelector('#service-enqueue')) return;
  const button = document.createElement('button');
  button.type = 'button'; button.id = 'service-enqueue';
  button.textContent = '确认排队 · 15 分钟内自动部署';
  button.addEventListener('click', () => {
    if (!document.getElementById('service-submit').disabled) void submit(true);
  });
  review.append(button);
}

export function queuePanel(page, refresh) {
  const { $, element, request, api, notice } = page;
  const root = $('service-queue'), pending = new Set();
  const labels = { waiting: '排队中', expired: '排队已过期', review: '复核未通过' };
  let rows = [];
  function show(next) {
    const changed = rows.some(row => row.status === 'waiting' && !next.some(item => item.taskId === row.taskId));
    if (JSON.stringify(rows) === JSON.stringify(next)) return changed;
    rows = next;
    const focus = document.activeElement?.dataset.queueTask;
    root.replaceChildren(); root.hidden = !rows.length;
    if (rows.length) root.append(element('h2', `部署队列 · ${rows.length}`));
    for (const row of rows) {
      const item = element('article'), title = element('div', `${row.repository} · v${row.version} · ${row.environment}`);
      const waiting = row.status === 'waiting';
      title.append(element('small', `${labels[row.status] ?? '状态未知'} · ${new Date(row.deadline).toLocaleString()} 截止`), element('small', row.taskId));
      const button = element('button', waiting ? '取消排队' : '已阅');
      button.type = 'button'; button.dataset.queueTask = row.taskId; button.disabled = pending.has(row.taskId);
      button.addEventListener('click', async () => {
        const version = page.generation;
        pending.add(row.taskId); button.disabled = true;
        try { await request(api + 'queue-cancel', { taskId: row.taskId }); }
        catch { if (version === page.generation) notice('队列变更未确认，请核对原任务 ' + row.taskId, 'error'); }
        finally {
          pending.delete(row.taskId); button.disabled = false;
          if (version === page.generation) void refresh();
        }
      });
      item.append(title, button); root.append(item);
      if (focus === row.taskId) button.focus({ preventScroll: true });
    }
    return changed;
  }
  return { show, active: () => rows.some(row => row.status === 'waiting'), reset() { pending.clear(); show([]); } };
}

export function pendingSummary(plan, id, connections) {
  return { id, action: plan.operation?.action ?? 'deploy', previous: plan.operation?.previous ?? null,
    application: { id: plan.application.manifest.id, name: plan.application.manifest.name, version: plan.application.manifest.version, repository: plan.application.repository, sourceSha: plan.application.sourceSha },
    environment: plan.policy.environment, connections: plan.connections, resources: plan.resources, targets: [], accountId: connections.find(row => row.id === plan.connections.cloudflare.id)?.target, ...(plan.previewOf ? { previewOf: plan.previewOf } : {}) };
}
