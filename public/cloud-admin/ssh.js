const actions = { install:'首次部署', update:'更新镜像', verify:'核验', restart:'重启', rollback:'回滚镜像',
  'verify-api':'核验 API 鉴权', 'rotate-api':'轮换 API 密钥', 'persist-objects':'持久化对象存储',
  'set-public-base-url':'配置公网基础地址', 'set-request-body-limits':'配置请求体上限', nginx:'更新 Nginx 片段' };
const states = { pending:'待验证', ready:'验证通过', failed:'验证失败', disabled:'已停用', queued:'已排队', running:'检查中',
  executing:'部署中', cancelled:'已撤回', rejected:'未执行', healthy:'容器健康', restored:'已恢复原配置，原服务健康',
  aborted:'已核实原状并终止', unknown:'结果未知，后续写入已阻止' };
function el(tag, text = '', css = '') {
  const node = document.createElement(tag); node.textContent = text; node.className = css; return node;
}
function button(text, click) {
  const b = el('button', text); b.type = 'button'; b.onclick = click; return b;
}
function field(parent, title, type = 'text', value = '') {
  const wrap = el('div', '', 'field'), label = el('label', title);
  const input = el(Array.isArray(type) ? 'select' : 'input');
  if (Array.isArray(type)) for (const [id, name] of type) input.add(new Option(name, id));
  else { input.type = type; input.autocomplete = type === 'password' ? 'new-password' : 'off'; }
  if (value !== '') input.value = value;
  input.setAttribute('aria-label', title); label.append(input); wrap.append(label); parent.append(wrap); return input;
}
function target({name, username, host, port, iap}) {
  const address = iap ? `${iap.project}/${iap.zone}/${iap.instance}` : host;
  return `${name} · ${iap ? 'IAP · ' : ''}${username}@${address}:${port}`;
}
function connectionForm(panel, save, cancel, prior) {
  const grid = el('div', '', 'form-grid'), controls = el('div', '', 'actions');
  const name = prior ? null : field(grid, 'SSH 连接名称');
  const route = prior ? null : field(grid, 'SSH 通道', [['direct','公网直连'],['iap','Google Cloud IAP']]);
  const host = prior ? null : field(grid, '公网地址');
  const port = prior ? null : field(grid, 'SSH 端口', 'number', '22');
  const project = prior ? null : field(grid, 'Google Cloud 项目 ID');
  const zone = prior ? null : field(grid, '可用区 Zone');
  const instance = prior ? null : field(grid, '虚拟机名称');
  const account = prior && !prior.iap ? null : field(grid, 'IAP 服务账号 JSON', 'file');
  const user = prior ? null : field(grid, '部署用户', 'text', 'deploy');
  const pin = prior ? null : field(grid, '主机指纹 SHA256');
  const file = field(grid, 'SSH 私钥文件', 'file'), password = field(grid, '私钥口令', 'password');
  const viaIap = () => prior ? !!prior.iap : route.value === 'iap';
  function clear() {
    password.value = ''; file.value = '';
    if (account) account.value = '';
  }
  if (route) {
    route.onchange = () => {
      clear();
      host.closest('.field').hidden = viaIap();
      port.disabled = viaIap();
      if (viaIap()) port.value = '22';
      for (const input of [project, zone, instance, account]) input.closest('.field').hidden = !viaIap();
    };
    route.onchange();
  }
  function submit(op) {
    const selected = file.files[0], passphrase = password.value, identity = account?.files[0];
    clear();
    save(op, async () => {
      const data = prior ? { id: prior.id, revision: prior.revision } : {
        name:name.value.trim(), port:Number(port.value), username:user.value.trim(), fingerprint:pin.value.trim(),
        ...(viaIap() ? { iap:{project:project.value.trim(),zone:zone.value.trim(),instance:instance.value.trim()} }
          : { host:host.value.trim().toLowerCase() }) };
      if (viaIap() && (!prior || identity)) {
        if (!identity || identity.size > 8192) throw new Error('identity');
        const { type, token_uri, universe_domain, client_email, private_key_id, private_key } = JSON.parse(await identity.text());
        if (type !== 'service_account' || !private_key || !client_email) throw new Error('identity');
        data.serviceAccount = { type, token_uri, universe_domain, client_email, private_key_id, private_key };
      }
      if (op === 'add' || (op === 'rotate' && (selected || passphrase || !identity))) {
        if (!selected || selected.size > 12000) throw new Error('key');
        data.credential = { privateKey:await selected.text(), passphrase };
      }
      return data;
    });
  }
  controls.append(button('取消', cancel), button(prior ? '验证并轮换' : '验证并保存 SSH', () => submit(prior ? 'rotate' : 'add')));
  if (!prior) controls.append(button('生成专用密钥', () => submit('generate')));
  panel.replaceChildren(el('h3', prior ? target(prior) : '添加 VPS / SSH'), grid, controls);
  (name ?? file).focus();
}

const versionLabel = (item, image) => item?.versions?.[image] ? `${item.versions[image]} · ${image}` : image;

function deploymentForm(panel, snapshot, review, cancel, call, instance) {
  const grid = el('div', '', 'form-grid'), controls = el('div', '', 'actions');
  const hosts = snapshot.hosts.filter(h => h.status === 'ready');
  const connection = field(grid, 'SSH 目标', hosts.map(h => [h.id, target(h)]), instance?.connection);
  const app = field(grid, 'VPS 应用', snapshot.profiles.map(p => [p.id,p.id]), instance?.profile.id);
  const project = field(grid, 'Compose 项目', 'text', instance?.project ?? 'sb-gateway');
  const port = field(grid, '回环端口', 'number', String(instance?.port ?? 4200));
  for (const input of [connection, app, project, port]) input.disabled = !!instance;
  const rollback = instance?.images.filter(d => d !== instance.image) ?? [];
  const choices = instance ? ['verify','update','restart', ...(rollback.length ? ['rollback'] : [])] : ['install'];
  if (instance?.profile.id === 'gateway-standalone') choices.push('verify-api','rotate-api','persist-objects','set-public-base-url','set-request-body-limits');
  const action = field(grid, 'VPS 操作', choices.map(a => [a,actions[a]]));
  const bodyLimit = field(grid, 'Responses 与 Compact 上限', [['50','50 MiB'],['128','128 MiB']]);
  const publicBaseUrl = field(grid, '公网 HTTPS 基础地址', 'url', instance?.publicBaseUrl ?? '');
  publicBaseUrl.placeholder = 'https://gateway.example.com';
  const version = field(grid, 'Gateway 稳定版', []), status = el('p');
  status.setAttribute('role','status');
  const image = field(grid, '镜像摘要 SHA256'), history = field(grid, '历史镜像', rollback.map(d => [d,versionLabel(instance,d)]));
  const commit = field(grid, '声明提交 SHA');
  const source = () => ['install','update'].includes(action.value) && snapshot.profiles.find(p=>p.id===app.value && p.service==='web')?.source;
  let releases = [];
  const check = button('检查版本', async () => {
    panel.disabled = true; status.textContent = '读取版本中…';
    try {
      const result = await call('releases',{ head:instance?.taskId ?? null });
      const { current } = result; releases = result.releases;
      version.replaceChildren(new Option('手填镜像摘要',''));
      for (const { tag } of releases) {
        const option = new Option(tag === current ? `${tag}（当前）` : tag,tag);
        option.disabled = tag === current; version.add(option);
      }
      status.textContent = (instance ? `当前 ${current ?? '版本未识别'} · ` : '') +
        (releases.length ? `近期最高稳定版 ${releases[0].tag}` : '暂无稳定版');
    } catch {
      releases = []; status.textContent = '版本读取失败，可重试或手填摘要。';
    } finally {
      if (grid.isConnected) {
        panel.disabled = false; sync(); (releases.length ? version : check).focus();
      }
    }
  });
  const choosing = () => app.value === 'gateway-standalone' && ['install','update'].includes(action.value);
  const selected = () => choosing() && releases.find(r => r.tag === version.value);
  function sync() {
    check.hidden = status.hidden = !choosing();
    version.closest('.field').hidden = !choosing() || !releases.length;
    history.closest('.field').hidden = action.value !== 'rollback';
    commit.closest('.field').hidden = !source();
    image.closest('.field').hidden = !['install','update'].includes(action.value) || !!selected() || !!source();
    publicBaseUrl.closest('.field').hidden = action.value !== 'set-public-base-url';
    bodyLimit.closest('.field').hidden = action.value !== 'set-request-body-limits';
  }
  action.onchange = app.onchange = version.onchange = sync;
  sync();
  controls.append(button('取消', cancel), check, button('预览 SSH 部署', () => {
    const release = selected();
    review({
      taskId: crypto.randomUUID(), connection: connection.value, project: project.value.trim(), port: Number(port.value),
      ...(action.value === 'set-request-body-limits' ? { responsesMiB:Number(bodyLimit.value) } : {}),
      app: app.value, action: action.value, ...(action.value === 'set-public-base-url' ? { publicBaseUrl:publicBaseUrl.value.trim() } : {}),
      ...(source() ? {commit:commit.value.trim(), image:null} : release ? { release, image:null } : {
        image: action.value === 'rollback' ? history.value : ['install','update'].includes(action.value) ? image.value.trim() : instance.image,
      }),
    });
  }));
  panel.replaceChildren(grid, status, controls); (instance ? action : connection).focus();
}

export function sshPanel(session, page) {
  document.getElementById('ssh-toggle')?.remove(); document.getElementById('ssh-panel')?.remove();
  if (!session?.sshEnabled) return;
  const settings = page === 'settings', panel = el('section'), content = el('fieldset'), notice = el('p');
  const toggle = button(settings ? 'VPS / SSH 连接' : 'VPS / SSH 部署', () => {
    if (panel.hidden) load(); else { panel.hidden = true; content.replaceChildren(); content.disabled = false; notice.textContent = ''; }
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
  });
  toggle.id = 'ssh-toggle'; toggle.setAttribute('aria-expanded', 'false'); toggle.setAttribute('aria-controls', 'ssh-panel');
  panel.id = 'ssh-panel'; panel.hidden = true; notice.setAttribute('role','status');
  panel.append(notice,content); document.querySelector('.status-line').after(panel);
  document.querySelector(settings ? '.page-heading' : '.page-heading .service-actions').append(toggle);
  let snapshot;
  async function call(op, body) {
    if (!panel.isConnected) throw new Error('stale');
    const result = await fetch('/api/admin/ssh' + (op ? '/' + op : ''), { credentials:'same-origin', redirect:'error',
      signal:AbortSignal.timeout(60000), ...(body ? { method:'POST', headers:{'content-type':'application/json','x-csrf-token':session.csrf},body:JSON.stringify(body) } : {}) });
    if (!result.ok) {
      const error = new Error('unconfirmed');
      if (op === 'preview' && result.status === 409) {
        const failure = await result.json();
        if (failure.error === 'ssh-preflight-failed' && /^[A-Z_]{1,40}$/.test(failure.code)) error.code = failure.code;
      }
      throw error;
    }
    const data = await result.json(); if (data.owner !== session.ownerId || !panel.isConnected) throw new Error('owner');
    return data;
  }
  async function perform(run, taskId, previewError) {
    if (toggle.disabled || !panel.isConnected) return;
    content.disabled = toggle.disabled = true; panel.hidden = false; notice.textContent = '处理中…'; notice.dataset.tone = '';
    try { await run(); notice.textContent = ''; }
    catch (error) {
      if (error.code && /^[A-Z_]{1,40}$/.test(error.code)) {
        notice.dataset.tone = 'error'; notice.textContent = `SSH 预检失败 · ${error.code}`; return;
      }
      if (previewError) { notice.dataset.tone = 'error'; notice.textContent = previewError; return; }
      content.replaceChildren(button('重新读取', load)); notice.dataset.tone = 'error';
      notice.textContent = taskId ? `提交结果未确认，请核对原任务 ${taskId}` : 'SSH 操作未确认，请核对连接、权限和部署条件。';
    } finally { content.disabled = toggle.disabled = false; }
  }
  async function refresh() { snapshot = await call(); render(); }
  function load() { return perform(refresh); }
  function save(op, body, id) {
    return perform(async () => { await call(op, typeof body === 'function' ? await body() : body); await refresh(); }, id);
  }
  function review(draft) {
    return perform(async () => {
      const { plan, expiresAt, confirmation } = await call('preview', draft);
      const host = snapshot.hosts.find(h => h.id === plan.connection && h.revision === plan.revision);
      const configured = snapshot.profiles.find(p=>p.id===draft.app);
      const matches = draft.commit ? plan.manifest?.commit === draft.commit && configured?.source === plan.profile.source &&
        configured.repository === plan.profile.repository && plan.manifest.image === plan.image && /^sha256:[a-f0-9]{64}$/.test(plan.image) :
        draft.release ? plan.release?.tag === draft.release.tag && plan.release.commit === draft.release.commit &&
        /^sha256:[a-f0-9]{64}$/.test(plan.image) : !plan.release && plan.image === draft.image;
      if (!host || plan.taskId !== draft.taskId || !matches || plan.action !== draft.action ||
          plan.connection !== draft.connection || plan.project !== draft.project || plan.port !== draft.port ||
          plan.profile.id !== draft.app || plan.publicBaseUrl !== draft.publicBaseUrl ||
          plan.responsesMiB !== draft.responsesMiB) throw new Error('stale');
      const rotate = plan.action === 'rotate-api', verifyApi = plan.action === 'verify-api';
      const cancel = button('取消预览', () => { notice.textContent = ''; render(); }), controls = el('div','','actions');
      content.replaceChildren(el('h3',`${actions[plan.action]} · ${target(host)}`), el('p',host.fingerprint),
        el('p',`${plan.project} · 127.0.0.1:${plan.port} · ${plan.profile.repository}@${plan.image}`));
      if (plan.previous) content.append(el('p','当前镜像 '+plan.previous));
      if (plan.manifest) content.append(el('p',`${plan.profile.source} · ${plan.manifest.commit} · 容器端口 ${plan.profile.containerPort}`),
        el('p',`.sba/vps.json · ${plan.manifest.checksum}`));
      if (plan.release) content.append(el('p',`Gateway ${plan.release.tag} · ${plan.release.commit}`));
      let keys;
      if (rotate || (plan.action === 'install' && plan.profile.service === 'gateway')) {
        content.append(rotate ? el('p','将重建 Gateway，服务可能短暂中断。旧 API 密钥将失效。','danger') :
          el('p','将创建独立数据卷、PostgreSQL、Redis 与 Gateway。'));
        const grid = el('div','','form-grid'); content.append(grid);
        keys = rotate ? [field(grid,'新 API 密钥（32–128 位）','password'),field(grid,'重复新 API 密钥','password')] :
          [field(grid,'管理令牌（32–128 位）','password'), field(grid,'API 密钥（32–128 位）','password')];
      } else if (plan.action === 'persist-objects') content.append(el('p','将对象存储固定到 /data/objects，仅重建 Gateway，服务可能短暂中断。'));
      else if (plan.action === 'set-public-base-url') content.append(el('p',`公网基础地址：${plan.publicBaseUrl}。仅重建 Gateway，保留数据、凭据与反向代理配置，服务可能短暂中断。`));
      else if (plan.action === 'set-request-body-limits') content.append(el('p',`全局与 Responses 上限 ${plan.responsesMiB} MiB，聊天默认 50 MiB。仅重建 Gateway，服务可能短暂中断。`));
      else if (plan.action !== 'verify' && !verifyApi) content.append(el('p','可能中断服务；镜像回滚不恢复数据。'));
      const confirm = button(rotate ? '确认轮换 API 密钥' : verifyApi ? '确认核验 API 鉴权' : '确认 SSH 部署', () => {
        if (Date.now() >= expiresAt) { render(); notice.textContent = '预览已过期'; return; }
        if (keys && keys.some(k => !/^[a-zA-Z0-9_-]{32,128}$/.test(k.value))) {
          notice.textContent = '密钥限 32–128 位字母、数字、下划线或短横线。'; return;
        }
        if (keys && (keys[0].value === keys[1].value) !== rotate) {
          notice.textContent = rotate ? '两次输入的新密钥不一致。' : '管理令牌和 API 密钥必须不同。'; return;
        }
        const credentials = keys ? { ...(rotate ? {} : { management:keys[0].value }), apiKey:keys[1].value } : null;
        for (const k of keys ?? []) k.value = '';
        content.replaceChildren(); save('submit', { plan, expiresAt, confirmation, credentials }, plan.taskId);
      });
      if (rotate) confirm.className = 'danger';
      controls.append(cancel,confirm);
      content.append(el('p',`${plan.taskId} · ${new Date(expiresAt).toLocaleTimeString()} 到期`), controls);
      requestAnimationFrame(() => cancel.focus());
    }, null, draft.release ? '版本预览失败，请核对版本、目标、镜像读取权限和 Buildx。' : null);
  }
  function render() {
    const controls = el('div','','actions'); controls.append(button('刷新 SSH', load)); content.replaceChildren(controls);
    if (settings) {
      controls.append(button('添加 SSH 连接', () => connectionForm(content, save, render)));
      for (const h of snapshot.hosts) {
        const ref = { id:h.id, revision:h.revision }, tools = el('div','','actions');
        content.append(el('h3',`${target(h)} · ${states[h.status]}`),el('p',h.fingerprint));
        if (h.publicKey) content.append(el('code',h.publicKey));
        tools.append(button('验证连接', () => save('verify', ref)),button(h.iap ? '轮换凭据' : '轮换私钥', () => connectionForm(content, save, render, h)));
        if (h.status !== 'disabled') tools.append(button('停用 SSH', () => {
          content.replaceChildren(el('p',`停用 ${target(h)}？`),button('取消',render),button('确认停用',() => save('disable', ref)));
        }));
        content.append(tools);
      }
      return;
    }
    const ready = snapshot.hosts.filter(h => h.status === 'ready');
    if (ready.length) controls.append(button('新建 VPS 服务', () => deploymentForm(content,snapshot,review,render,call)));
    else content.append(el('p','暂无已验证的 SSH 连接'));
    for (const item of snapshot.instances) {
      const host = snapshot.hosts.find(h => h.id === item.connection);
      content.append(el('h3',`${item.project} · ${host.name} · 127.0.0.1:${item.port}`),el('p',versionLabel(item,item.image)));
      const blocked = snapshot.tasks.some(t => t.status === 'unknown' && t.plan.connection === item.connection && t.plan.project === item.project);
      if (host.status === 'ready' && !blocked) content.append(button('管理实例', () => deploymentForm(content,snapshot,review,render,call,item)));
    }
    for (const { plan, status, created, code, canAbort } of snapshot.tasks) {
      const api = ['rotate-api','verify-api'].includes(plan.action);
      const label = plan.action === 'set-public-base-url' && status === 'healthy' ? '公网地址就绪验证通过' : plan.action === 'persist-objects' && status === 'healthy' ? '持久化验证通过' : api && status === 'healthy' ? 'API 鉴权通过' : api && status === 'rejected' ? '检查未通过，未变更' : states[status];
      const detail = plan.nginx ? ` · 目标 Nginx v${plan.nginx.desired.version}` :
        plan.action === 'set-request-body-limits' ? ` · ${plan.responsesMiB} MiB` : '';
      const outcome = plan.nginx && status === 'healthy' ? 'Nginx 与容器核验通过' : label;
      const diagnostic = code && status !== 'healthy' ? ` · ${code}` : '';
      content.append(el('p',`${new Date(created).toLocaleString()} · ${plan.project} · ${actions[plan.action]}${detail} · ${outcome}${diagnostic} · ${plan.taskId}`));
      if (status === 'queued') content.append(button('撤回任务', () => save('cancel',{taskId:plan.taskId})));
      if (status === 'unknown' || (['executing','running'].includes(status) && Date.now()-created>900000)) {
        content.append(button('核对原任务', () => save('reconcile',{taskId:plan.taskId})));
      }
      const host = snapshot.hosts.find(h => h.id === plan.connection);
      if (canAbort && status === 'unknown' && host?.status === 'ready') content.append(button('核实原状并终止', () => {
        const cancel = button('取消', render), confirm = button('确认核实并终止', () =>
          save('abort', { taskId:plan.taskId, revision:host.revision }, plan.taskId));
        confirm.className = 'danger';
        content.replaceChildren(el('h3', `${target(host)} · ${plan.project}`), el('p',plan.taskId),
          el('p',plan.previous ? `原容器 · ${plan.previous}` : '首装前空现场'),
          el('p','核实后将解除写入阻止，不会回滚数据。'), cancel, confirm);
        cancel.focus();
      }));
    }
  }
}
