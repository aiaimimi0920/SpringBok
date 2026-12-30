const actions = { verify: '核验镜像', deploy: '首次部署', update: '更新镜像' };
const statuses = { queued: '排队中', claimed: '已领取', healthy: '容器健康', rejected: '未执行或核验失败',
  expired: '已过期', cancelled: '已撤回', aborted: '已核实原状并终止', unknown: '结果未知，已阻止后续任务' };
function element(tag, text = '') {
  const el = document.createElement(tag); el.textContent = text; return el;
}
function button(text, run) {
  const el = element('button', text); el.type = 'button'; el.addEventListener('click', run); return el;
}
function select(parent, name, options) {
  const label = element('label', name), field = element('select');
  field.setAttribute('aria-label', name);
  for (const [value, text] of options) field.add(new Option(text, value));
  label.append(field); parent.append(label); return field;
}
function summary(request) {
  const { project, service, repository } = request.target;
  return `${actions[request.action]} · ${project}/${service} · ${repository} · ${request.previous ? request.previous + ' → ' : ''}${request.image}`;
}
export function vpsView(server, parent, session) {
  const panel = element('div'), content = element('div'), notice = element('p');
  panel.dataset.vps = server.id; notice.setAttribute('role', 'status');
  const refresh = button('VPS 部署', () => perform(load));
  panel.append(refresh, notice, content); parent.append(panel);
  async function call(path = '', body) {
    if (!panel.isConnected) throw new Error('detached');
    const res = await fetch(`/api/admin/nodes/${server.id}/vps${path}`, {
      credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(10000),
      ...(body ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': session.csrf }, body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error('unconfirmed');
    const data = await res.json(), scope = path === '/preview' ? data.input : data;
    if (scope.ownerId !== session.ownerId || scope.nodeId !== server.id) throw new Error('scope mismatch');
    return data;
  }
  async function perform(run, id = '') {
    if (refresh.disabled || !panel.isConnected) return;
    refresh.disabled = true; content.replaceChildren(); notice.textContent = '处理中…'; notice.dataset.tone = '';
    try { await run(); notice.textContent = ''; }
    catch {
      content.replaceChildren(); notice.dataset.tone = 'error';
      notice.textContent = id ? `结果未确认，请刷新核对原任务 ${id}` : '读取或预览失败，请刷新核对。';
    } finally { refresh.disabled = false; refresh.textContent = '刷新 VPS'; }
  }
  function mutate(path, body, id) { return perform(async () => { await call(path, body); await load(); }, id); }
  async function preview(request) {
    const data = await call('/preview', request);
    if (JSON.stringify(data.input.request) !== JSON.stringify(request)) throw new Error('preview mismatch');
    const confirm = button('确认提交', () => {
      if (Date.now() >= data.expiresAt) { content.replaceChildren(); notice.textContent = '预览已过期'; return; }
      mutate('/submit', data, request.requestId);
    });
    confirm.className = 'primary';
    content.append(element('strong', server.name), element('p', summary(request)), element('p', `配置 ${request.target.specDigest}`),
      element('p', `请求 ${request.requestId} · ${new Date(data.expiresAt).toLocaleTimeString()} 到期`));
    if (request.action !== 'verify') content.append(element('p', '将启动或替换服务容器，可能短暂中断；不自动回滚。'));
    const controls = element('div'); controls.className = 'actions';
    const cancel = button('取消预览', () => perform(load)); controls.append(cancel, confirm); content.append(controls); cancel.focus();
  }
  function form({ targets, revision }) {
    const project = select(content, 'VPS 服务', targets.map(({ target: t }, i) => [String(i), `${t.project}/${t.service}`]));
    const action = select(content, '操作', Object.entries(actions));
    const image = select(content, '目标镜像摘要', []), previous = select(content, '当前镜像摘要', []);
    const review = button('预览任务', () => {
      const request = { requestId: crypto.randomUUID(), revision, target: targets[project.value].target,
        action: action.value, image: image.value, previous: action.value === 'update' ? previous.value : null };
      perform(() => preview(request));
    });
    function update() {
      const updating = action.value === 'update'; previous.parentElement.hidden = !updating;
      review.disabled = updating && (!previous.value || previous.value === image.value);
    }
    function reset() {
      const { digests } = targets[project.value].target;
      for (const field of [image, previous]) field.replaceChildren(...digests.map(d => new Option(d, d)));
      action.options[2].disabled = digests.length < 2; action.value = 'verify'; update();
    }
    project.onchange = reset; action.onchange = image.onchange = previous.onchange = update;
    content.append(review); reset();
  }
  async function load() {
    const { result } = await call(), { jobs, targets, revision } = result;
    const last = jobs.at(-1);
    if (last?.status === 'queued') {
      const { requestId } = last.input.request;
      content.append(button('撤回任务', () => mutate('/cancel', { requestId, revision }, requestId)));
    }
    if (last?.status === 'unknown' && ['COMPOSE_EXIT', 'POSTCHECK_FAILED'].includes(last.receipt?.code)) {
      const { requestId } = last.input.request;
      if (last.resolution?.expiresAt > Date.now()) content.append(element('p', `等待节点核实 · ${new Date(last.resolution.expiresAt).toLocaleTimeString()} 到期`));
      else content.append(button('核实原状并终止', () => {
        const cancel = button('取消', () => perform(load));
        const confirm = button('确认核实并终止', () => mutate('/authorize-abort', { requestId, revision }, requestId));
        confirm.className = 'danger';
        content.replaceChildren(element('strong', server.name), element('p', summary(last.input.request)), element('p', requestId),
          element('p', '两分钟内节点核实原状后将解除阻止，不会回滚数据。'), cancel, confirm);
        cancel.focus();
      }));
    }
    if (!last || ['healthy', 'cancelled', 'rejected', 'expired', 'aborted'].includes(last.status)) {
      if (targets.length) form(result);
      else content.append(element('p', '暂无在线部署目标'));
    }
    for (const { status, input, queuedAt, receipt } of jobs.slice().reverse()) {
      const diagnostic = receipt?.code ? ` · ${receipt.code}` : '';
      const row = element('p', `${statuses[status] ?? '未知'}${diagnostic} · ${new Date(queuedAt).toLocaleString()} · ${summary(input.request)} · ${input.request.requestId}`);
      if (status === 'unknown' || status === 'rejected') row.dataset.tone = 'error';
      content.append(row);
    }
  }
}
