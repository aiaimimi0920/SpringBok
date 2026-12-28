import { activeJob, attentionGroups, boundResources, confirmedVersion, resourceCountText, resourceMetrics, statusText, statusTone, unavailableService, verificationStatus } from './service-model.mjs';
import { resourceLabels } from './resource-model.mjs';
import { importedDetails } from './service-import.js';
import { resumePreparation, restartLabel, supersedeUpdate } from './preparation-recovery.js';
import { retireService } from './service-retirement.js';
import { observeService } from './service-observation.js';
import { inspectRecovery } from './service-recovery.js';
import { performancePanel } from './service-performance.js';
import { queuePanel } from './service-queue.js';

export function createServiceList(page) {
  const { $, element, api, pool, request, notice, openDialog, openDeletePreview, openDeleteService } = page;
  const current = version => version === page.generation;
  const clearPerformance=performancePanel(page);
  const queue = queuePanel(page, refreshInstances);
  let instances = new Map(), states = new Map();
  const usage = new Map(), historyRecords = new Map(), usagePending = new Set(), deletionChecks = new Set();
  const expanded = new Set(), statistics = new Set();
  let pollTimer, listBusy = false, pendingFullRefresh = false, refreshAfterDialog = false;

  let filter = 'all';
  const inbox = $('service-inbox'), filters = new Map();
  const labels = { all: '全部', attention: '待处理', uncertain: '未确认', held: '占用通道', recovery: '恢复候选', verify: '待验证', failed: '失败' };
  for (const key of Object.keys(labels)) {
    const button = element('button'); button.type = 'button'; button.dataset.filter = key;
    button.setAttribute('aria-controls', 'service-list');
    button.addEventListener('click', () => { filter = key; renderInstances(); });
    filters.set(key, button); inbox.append(button);
  }
  const refresh = element('button', '刷新状态'); refresh.type = 'button';
  const progress = element('small', '', 'muted');
  refresh.addEventListener('click', () => { if (!listBusy) { notice(''); void refreshInstances(); } }); inbox.append(progress, refresh);

  function visibleInstances() {
    const visible = [], counts = { all: 0, attention: 0, loading: 0 };
    for (const [id, entry] of instances) {
      const state = states.get(id);
      if (state?.status === 'deleted') continue;
      if (!state) counts.loading++;
      const groups = attentionGroups(state);
      counts.all++; if (groups.length) counts.attention++;
      for (const key of groups) counts[key] = (counts[key] ?? 0) + 1;
      if (filter === 'all' || (filter === 'attention' ? groups.length : groups.includes(filter))) visible.push([id, entry]);
    }
    inbox.hidden = !counts.all && filter === 'all';
    progress.hidden = !counts.loading;
    progress.textContent = counts.loading ? `读取中 ${counts.loading}` : '';
    for (const [key, button] of filters) {
      button.textContent = `${labels[key]} ${counts[key] ?? 0}`;
      button.setAttribute('aria-pressed', String(key === filter));
    }
    return visible;
  }

  function focusKey(node, key) { node.dataset.focusKey = key; return node; }
  function fold(key, label, content) {
    const details = element('details'), summary = focusKey(element('summary', label), key);
    details.open = statistics.has(key); details.append(summary, content);
    details.addEventListener('toggle', () => { if (details.isConnected) details.open ? statistics.add(key) : statistics.delete(key); });
    return details;
  }
  const effects = { NONE: '无写入', COMMITTED: '已写入', POSSIBLE: '可能已写入' };
  function appendCheckpoints(panel, key, journal) {
    if (!journal?.events?.length) return;
    const data = element('dl');
    const states = { started: '已开始', succeeded: '已完成', failed: '失败', unknown: '未确认' };
    for (const {event, recordedAt} of journal.events) {
      const resources = event.resources.map(item => item.key).join('、');
      data.append(element('dt', `${event.sequence} · ${event.id}`),
        element('dd', [states[event.status], effects[event.effects], resources, new Date(recordedAt).toLocaleString()].filter(Boolean).join(' · ')));
    }
    panel.append(fold(key, `应用检查点 · ${journal.events.length} 条`, data));
  }
  function appendDiagnostics(panel, key, result, label) {
    const d = result?.diagnostics;
    if (!d) return;
    const data = element('dl');
    const states = { succeeded: '成功', failed: '失败', unknown: '未确认', skipped: '跳过' };
    const recovery = { NEW_BUILD_REQUIRED: '需重新构建', RECONCILE_REQUIRED: '需核对现场',
      RETRY_AFTER_REVIEW: '审核后评估重试', MANUAL_REVIEW: '需人工核查' };
    const add = (name, value) => data.append(element('dt', name), element('dd', String(value)));
    if (d.durationMs !== undefined) add('执行耗时', `${d.durationMs} ms`);
    if (d.runner) add('源码检出', `${d.runner.checkoutMs} ms`);
    if (d.runner?.artifactsMs != null) add('制品准备', `${d.runner.artifactsMs} ms`);
    if (d.failedStep) add('异常阶段', d.failedStep);
    if (d.category) {
      add('故障分类', d.category);
      add('应用报告', effects[d.effects]);
      add('恢复建议', recovery[d.recovery]);
    }
    if (d.providerStatus !== undefined) add('HTTP 状态', d.providerStatus);
    if (d.providerCode !== undefined) add('供应商代码', d.providerCode);
    for (const stage of d.stages ?? []) {
      add(stage.id, `${states[stage.status]} · ${effects[stage.effects]} · ${stage.durationMs} ms`);
    }
    panel.append(fold(key, label + (d.stages ? ` · ${d.stages.length} 阶段` : ''), data));
  }
  function renderInstances() {
    const active = document.activeElement?.dataset.focusKey;
    const mainEl = document.querySelector('main'), scroll = mainEl?.scrollTop ?? 0;
    const preScroll = new Map([...$('service-list').querySelectorAll('pre[data-scroll-key]')].map(node => [node.dataset.scrollKey, node.scrollTop]));
    const rows = [];
    for (const [id, entry] of visibleInstances()) {
      const state = states.get(id), instance = state?.instance ?? entry.summary, app = instance?.application;
      const status = state?.status ?? state?.job?.status ?? 'loading', confirmed = confirmedVersion(state);
      const li = element('li'); li.dataset.instanceId = id;
      const row = element('div', undefined, 'service-row');
      const title = element('div', undefined, 'service-title'); title.append(element('h2', app?.name ?? '部署任务'), element('p', app?.repository ?? entry.taskId, 'muted'));
      if (instance?.previewOf) title.append(element('small', '预升级测试 · ' + instance.previewOf.environment));
      if (filter !== 'all') {
        const task = state?.deletion?.operationId ?? state?.taskId ?? entry.taskId;
        if (task) title.append(element('small', task, 'muted'));
      }
      const version = element('div', undefined, 'service-version');
      version.append(element('span', confirmed ? (state?.observation ? '上次确认 v' : 'v') + confirmed.version : instance?.action === 'import' ? '版本未知' : app ? '目标 v' + app.version : '—'));
      if (state?.observation) version.append(element('small', '现场登记：目标 v' + state.observation.requestedVersion));
      else if (instance?.action === 'update' && !['succeeded', 'deployed-unverified'].includes(status)) version.append(element('small', ' → v' + app.version));
      const target = element('div'); target.append(element('span', instance?.environment ?? '—'), element('small', page.connections.find(row => row.id === instance?.connections?.cloudflare.id)?.accountName ?? instance?.accountId ?? '—'));
      if (!instance?.previewOf && ['succeeded', 'deployed-unverified', 'imported'].includes(status)) {
        const liveUrl = (instance?.targets ?? []).find(t => t.kind === 'domain' && /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(t.value))?.value;
        if (liveUrl) {
          const link = focusKey(element('a', new URL(liveUrl).host, 'service-url'), id + '/live-url');
          link.href = liveUrl; link.target = '_blank'; link.rel = 'noopener noreferrer'; target.append(link);
        }
      }
      const label = instance?.action === 'destroy-preview' || state?.job?.request?.context?.cleanup ? ({ running: '正在清理', failed: '清理失败', unknown: '清理结果未确认' })[status] : null;
      const verification = state?.verification && verificationStatus(state.verification.status);
      const parentStatus = state?.job?.status ?? status;
      const deployment = parentStatus === 'deployed-unverified' && verification ? '已部署，待验收' : statusText(parentStatus);
      const summary = status === parentStatus ? deployment : statusText(status);
      const receipts = element('div');
      const badge = element('span', state?.observation && status === 'unknown' ? '历史保全未确认' : label ?? summary, 'service-status');
      badge.dataset.tone = statusTone(status); receipts.append(badge);
      if (state?.lane?.status === 'held') receipts.append(element('small', '占用通道'));
      if (state?.lane?.status === 'unknown') receipts.append(element('small', '通道未确认'));
      if (verification && status !== 'unavailable' && !state.deletion) {
        const availability = element('small', verification.label);
        availability.dataset.tone = verification.tone; receipts.append(availability);
      }
      const resource = element('div', resourceCountText(instance), 'service-bindings');
      if (instance?.connections) {
        const bound = boundResources(instance), values = bound.slice(0, 2).map(item => `${item.name} ${resourceMetrics(instance, item, usage)[0].text}`);
        resource.append(element('small', values.join(' · ') + (bound.length > 2 ? ` · +${bound.length - 2}` : '')));
      }
      const actions = element('div', undefined, 'service-actions');
      const detail = focusKey(element('button', expanded.has(id) ? '收起' : '详情'), id + '/detail'); detail.type = 'button';
      detail.setAttribute('aria-expanded', String(expanded.has(id))); detail.setAttribute('aria-controls', 'details-' + id);
      detail.addEventListener('click', () => { expanded.has(id) ? expanded.delete(id) : expanded.add(id); renderInstances(); });
      actions.append(detail);
      if (instance?.previewOf) {
        for (const [urlIndex, url] of (state?.testUrls ?? []).entries()) { const link = focusKey(element('a', '测试地址'), id + '/test-url-' + urlIndex); link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'; actions.append(link); }
        const remove = focusKey(element('button', '删除测试环境', 'danger'), id + '/delete-preview'); remove.type = 'button'; remove.disabled = !state?.canDeletePreview || !page.session;
        remove.addEventListener('click', () => void openDeletePreview(state, remove)); actions.append(remove);
        if (state?.canRestart) {
          const restart = focusKey(element('button', restartLabel(state)), id + '/resume'); restart.type = 'button'; restart.disabled = !page.session;
          restart.addEventListener('click', () => { const version = page.generation; restart.disabled = true; void resumePreparation(state, restart, { request, refresh: refreshInstances, notice, current: () => current(version) && !!page.session }, true); }); actions.append(restart);
        }
      } else {
        const update = focusKey(element('button', '升级'), id + '/update'); update.type = 'button'; update.disabled = !state?.canUpdate || !page.session;
        update.addEventListener('click', () => void openDialog(state, update));
        const test = focusKey(element('button', '预升级测试'), id + '/preview'); test.type = 'button'; test.disabled = !state?.canPreview || !page.session;
        test.addEventListener('click', () => void openDialog(state, test, 'rehearse')); actions.append(update, test);
        const remove = focusKey(element('button', '删除', 'danger'), id + '/delete'); remove.type = 'button'; remove.disabled = !state?.canDelete || !page.session;
        remove.addEventListener('click', () => void openDeleteService(state, remove)); actions.append(remove);
        if (state?.canRetire) {
          const retire = focusKey(element('button', '退役登记'), id + '/retire'); retire.type = 'button'; retire.disabled = !page.session;
          retire.addEventListener('click', () => { const version = page.generation; void retireService(state, retire, { request, refresh: refreshInstances, notice, current: () => current(version) && !!page.session }); }); actions.append(retire);
        }
        if (state?.canObserve) {
          const observe = focusKey(element('button', '核对现场版本'), id + '/observe'); observe.type = 'button'; observe.disabled = !page.session;
          observe.addEventListener('click', () => { const version = page.generation; void observeService(state, observe, { element, request, refresh: refreshInstances, current: () => current(version) && !!page.session }); }); actions.append(observe);
        }
        if (state?.canReconcileDeletion) {
          const check = focusKey(element('button', '核对删除结果'), id + '/delete-reconcile'); check.type = 'button'; check.disabled = !page.session || deletionChecks.has(id);
          check.addEventListener('click', async () => {
            if (!page.session || deletionChecks.has(id)) return;
            const version = page.generation, hadFocus = document.activeElement === check; let reconciledDeleted = false; deletionChecks.add(id); check.disabled = true;
            try {
              const result = await request(api + 'delete-reconcile', { instanceId: id, operationId: state.deletion.operationId });
              reconciledDeleted = result.status === 'deleted';
              if (current(version)) notice(reconciledDeleted ? '服务及关联数据已删除' : '删除结果仍未确认', reconciledDeleted ? 'success' : 'warning');
            } catch (error) { if (current(version)) notice(error.message, 'error'); }
            finally { if (current(version)) {
              deletionChecks.delete(id); await refreshInstances();
              if (current(version) && hadFocus && (reconciledDeleted || states.get(id)?.status === 'deleted') && document.activeElement === document.body) $('service-add').focus({ preventScroll: true });
            } }
          }); actions.append(check);
        }
        if (state?.canSupersede && status === 'preparation-unconfirmed') {
          const replace = focusKey(element('button', '替换升级'), id + '/supersede'); replace.type = 'button'; replace.disabled = !page.session;
          replace.addEventListener('click', () => {
            const version = page.generation; replace.disabled = true;
            supersedeUpdate(state, replace, { element, request, refresh: refreshInstances, notice,
              current: () => current(version) && !!page.session && states.get(id)?.taskId === state.taskId && states.get(id)?.canSupersede });
          }); actions.append(replace);
        }
        if (state?.canResume || state?.canRestart) {
          const resume = focusKey(element('button', state.canRestart ? restartLabel(state) : '继续部署'), id + '/resume'); resume.type = 'button'; resume.disabled = !page.session;
          resume.addEventListener('click', () => { const version = page.generation; resume.disabled = true; void resumePreparation(state, resume, { request, refresh: refreshInstances, notice, current: () => current(version) && !!page.session }, !!state.canRestart); }); actions.append(resume);
        }
        if(state?.canVerify){
          const verify=focusKey(element('button','验证可用性'),id+'/verify');verify.type='button';verify.disabled=!page.session;
          verify.addEventListener('click',async()=>{
            const version=page.generation;verify.disabled=true;
            try{await request(api+'verify',{instanceId:id,previousTaskId:state.taskId});if(current(version))await refreshInstances();}
            catch(error){if(current(version))notice(error.message,'error');}
          });actions.append(verify);
        }
      }
      if(state?.canInspect && status!=='unavailable'){
        const inspect=focusKey(element('button','恢复核对'),id+'/inspect');inspect.type='button';inspect.disabled=!page.session;
        inspect.onclick=()=>{const version=page.generation;void inspectRecovery(state,inspect,{element,request,refresh:refreshInstances,current:()=>current(version)&&!!page.session});};
        actions.append(inspect);
      }
      if(state?.canRepair){
        const repair=focusKey(element('button','修复'),id+'/repair');repair.type='button';repair.disabled=!page.session;
        repair.addEventListener('click',()=>void openDialog(state,repair,'repair'));actions.append(repair);
      }
      row.append(title, version, target, receipts, resource, actions); li.append(row);
      const detailPanel = element('div', undefined, 'service-details'); detailPanel.id = 'details-' + id; detailPanel.hidden = !expanded.has(id);
      if (instance) {
        const info = element('dl');
        for (const [name, value] of [['实例', id], ['任务', state?.taskId ?? entry.taskId ?? '—'], ['目标版本', app?.version ? `v${app.version} · ${app.sourceSha}` : '—'], ['最近提交', new Date(entry.createdAt).toLocaleString()], ['错误代码', state?.job?.errorCode ?? state?.errorCode ?? '—']]) info.append(element('dt', name), element('dd', value));
        for (const holder of state?.lane?.taskIds ?? []) info.append(element('dt', '占用通道'), element('dd', holder));
        detailPanel.append(info);
        appendCheckpoints(detailPanel, id + '/checkpoints', state?.checkpoints);
        if(state?.engine){
          const {state:phase,heartbeat,history}=state.engine;
          const data=element('dl');
          data.append(element('dt','执行状态'),element('dd',phase));
          if(heartbeat)data.append(element('dt','心跳'),element('dd',new Date(heartbeat).toLocaleString()));
          for(const event of history)data.append(element('dt',event.phase==='intent'?'交接请求':'已交接'),element('dd',new Date(event.at).toLocaleString()));
          detailPanel.append(fold(id+'/engine','执行器与锁交接',data));
        }
        if(state?.timing?.totalMs!=null)detailPanel.append(element('p',`提交至回执 · ${state.timing.totalMs} ms`));
        appendDiagnostics(detailPanel, id + '/diagnostics', state?.job?.result, '执行诊断');
        if (state?.observation) {
          const observed = state.observation, proof = element('dl');
          for (const [name, value] of [['现场核对时间', new Date(observed.observedAt).toLocaleString()], ['关联目标', `v${observed.requestedVersion} · ${observed.requestedSourceSha}`],
            ...observed.components.map(row => [row.name, row.versionId]), ['历史数据保全', '未确认']]) proof.append(element('dt', name), element('dd', value));
          detailPanel.append(proof);
        }
        if(state?.verification){
          const verified=state.verification,proof=element('dl');
          const prefix = status === 'unavailable' ? '上次' : '';
          for (const [name, value] of [[prefix + '部署结果', deployment], [prefix + '可用性验证', verification.detail],
            ['验证任务', verified.taskId], ['验证提交时间', new Date(verified.createdAt).toLocaleString()]]) {
            proof.append(element('dt', name), element('dd', value));
          }
          const verifyPre = element('pre',JSON.stringify(verified.job?.result??{status:verified.status,errorCode:verified.errorCode??null},null,2)); verifyPre.dataset.scrollKey = id + '/verify-pre';
          detailPanel.append(proof,fold(id+'/verification','验证回执',verifyPre));
          appendDiagnostics(detailPanel, id + '/verify-diagnostics', verified.job?.result, '验证诊断');
          if(/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/[0-9]+$/.test(verified.runUrl??'')){const link=focusKey(element('a','验证记录'),id+'/verify-run');link.href=verified.runUrl;link.target='_blank';link.rel='noopener noreferrer';detailPanel.append(link);}
        }
        if (state?.status === 'imported') detailPanel.append(importedDetails(state));
        for (const bound of boundResources(instance)) {
          const metrics = element('dl');
          for (const metric of resourceMetrics(instance, bound, usage)) metrics.append(element('dt', metric.label + ' · ' + metric.periodLabel), element('dd', metric.text));
          const shared = [...instances.values()].filter(other => {
            if (states.get(other.id)?.status === 'deleted') return false;
            const candidate = states.get(other.id)?.instance ?? other.summary;
            return boundResources(candidate).some(resource => resource.accountId === bound.accountId && resource.kind === bound.kind && resource.id === bound.id);
          }).length > 1;
          detailPanel.append(fold(id + '/resource/' + bound.accountId + '/' + bound.kind + '/' + bound.id, `${resourceLabels[bound.kind]} · ${bound.name} · ${shared ? '共享资源用量' : '资源级用量'}`, metrics));
        }
        if (state?.job?.result?.checks?.length) {
          const checks = element('dl');
          for (const check of state.job.result.checks) checks.append(element('dt', check.id), element('dd', (check.passed ? '通过' : '未通过') + (check.durationMs !== undefined ? ` · ${check.durationMs} ms` : '')));
          detailPanel.append(fold(id + '/checks', '应用检查 · ' + state.job.result.checks.length, checks));
        }
        const records = element('div');
        for (const item of state?.history ?? []) {
          const itemRow = element('div', undefined, 'service-history-row');
          const button = focusKey(element('button', `${({ update: '升级', repair: '修复', recover: '恢复', preview: '预升级测试', 'destroy-preview': '删除测试环境' })[item.action] ?? '部署'} · ${item.application ? 'v' + item.application.version : item.taskId} · ${new Date(item.createdAt).toLocaleString()}`), id + '/task/' + item.taskId); button.type = 'button';
          if (item.supersededBy) button.append(' · 已替换');
          const output = element('pre'), cached = historyRecords.get(item.taskId); output.dataset.scrollKey = id + '/history-pre/' + item.taskId; if (cached) output.textContent = JSON.stringify(cached.job ?? cached, null, 2);
          button.addEventListener('click', async () => {
            if (historyRecords.has(item.taskId)) { historyRecords.delete(item.taskId); renderInstances(); return; }
            const version = page.generation; button.disabled = true;
            try { const record = await request(api + 'state', { taskId: item.taskId }); if (current(version)) { historyRecords.set(item.taskId, record); renderInstances(); } }
            catch (error) { if (current(version)) notice(error.message, 'error'); }
            finally { button.disabled = false; }
          });
          itemRow.append(button);
          appendCheckpoints(itemRow, id + '/history-checkpoints/' + item.taskId, cached?.checkpoints);
          appendDiagnostics(itemRow, id + '/history-diagnostics/' + item.taskId, cached?.job?.result, '历史诊断');
          itemRow.append(output); records.append(itemRow);
        }
        if (state?.status !== 'imported') detailPanel.append(fold(id + '/history', '执行记录 · ' + (state?.history?.length ?? 0), records));
        const result = element('pre', JSON.stringify(state?.deletion ?? (state?.status === 'imported' ? state.provenance : state?.job?.result ?? { status, errorCode: state?.errorCode ?? state?.job?.errorCode ?? null }), null, 2));
        result.dataset.scrollKey = id + '/receipt-pre';
        detailPanel.append(fold(id + '/receipt', state?.status === 'imported' ? '导入来源' : '最近回执', result));
        if (/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/[0-9]+$/.test(state?.runUrl ?? '')) {
          const link = focusKey(element('a', 'GitHub Actions'), id + '/github-run'); link.href = state.runUrl; link.target = '_blank'; link.rel = 'noopener noreferrer'; detailPanel.append(link);
        }
      }
      li.append(detailPanel); rows.push(li);
    }
    $('service-list').replaceChildren(...rows);
    if (mainEl) mainEl.scrollTop = scroll;
    for (const [key, top] of preScroll) if (top > 0) { const node = $('service-list').querySelector(`pre[data-scroll-key="${CSS.escape(key)}"]`); if (node) node.scrollTop = top; }
    $('service-empty').textContent = filter === 'all' ? '尚无服务部署' : '暂无匹配任务';
    $('service-empty').hidden = rows.length > 0 || !progress.hidden;
    if (active) {
      const target = document.querySelector(`[data-focus-key="${CSS.escape(active)}"]`);
      const id = active.split('/')[0], removed = !instances.has(id) || states.get(id)?.status === 'deleted';
      const fallback = filter !== 'all' ? filters.get(filter) : removed ? $('service-add') : null;
      (target ?? fallback)?.focus({ preventScroll: true });
    }
  }
  async function loadUsage(instance, version) {
    if (!instance?.connections || !page.session) return;
    const sources = new Map(boundResources(instance).filter(row => row.id && row.connectionId).map(row => [row.connectionId + '/' + row.kind, row]));
    await pool([...sources], async ([key, { kind, connectionId }]) => {
      if (usagePending.has(key) || Date.now() - (usage.get(key)?.checkedAt ?? 0) < 60000) return;
      usagePending.add(key);
      try {
        const result = await request('/api/admin/resources', { action: 'usage', connectionId, kind });
        if (current(version)) { usage.set(key, result); renderInstances(); }
      } catch { if (current(version)) usage.set(key, { status: 'unavailable', checkedAt: Date.now() }); }
      finally { if (current(version)) usagePending.delete(key); }
    }, 2);
  }
  function activeInstance(state) {
    if (state?.status === 'deleted') return false;
    return ['deleting', 'submitting'].includes(state?.status) || activeJob(state?.verification?.status) || activeJob(state?.job?.status ?? state?.status);
  }
  async function refreshInstances(activeOnly = false) {
    if (!page.session) return;
    // A full read, including the one following submit/import, satisfies a deferred resume.
    if (!activeOnly) refreshAfterDialog = false;
    if (listBusy) { if (!activeOnly) pendingFullRefresh = true; return; }
    const version = page.generation; listBusy = true;
    try {
      if (activeOnly && queue.active()) {
        try {
          const result = await request(api + 'queue-list', {}); if (!current(version)) return;
          if (queue.show(result.queue)) activeOnly = false;
        } catch (error) { if (!current(version)) return; notice(error.message, 'error'); }
      }
      if (!activeOnly) {
        const result = await request(api + 'services'); if (!current(version)) return;
        queue.show(result.queue ?? []);
        instances = new Map(result.services.map(entry => [entry.id, entry]));
        states = new Map([...states].filter(([id, state]) => instances.has(id) && state.taskId === instances.get(id).taskId));
      }
      instances = new Map([...instances].sort((a, b) => b[1].createdAt - a[1].createdAt)); renderInstances();
      await pool([...instances.keys()].filter(id => !activeOnly || activeInstance(states.get(id))), async id => {
        try {
          const state = await request(api + 'service-state', { instanceId: id, reconcile: true });
          if (!current(version)) return; states.set(id, state); renderInstances();
          if (state.status !== 'deleted') await loadUsage(state.instance, version);
        } catch (error) { if (current(version)) { states.set(id, unavailableService(states.get(id))); notice(error.message, 'error'); renderInstances(); } }
      });
    } catch (error) {
      if (current(version)) {
        for (const id of instances.keys()) states.set(id, unavailableService(states.get(id)));
        renderInstances(); notice(error.message, 'error');
      }
    } finally {
      if (current(version)) {
        listBusy = false; clearTimeout(pollTimer);
        if (pendingFullRefresh) { pendingFullRefresh = false; void refreshInstances(false); }
        else if (!document.hidden && !refreshAfterDialog && (queue.active() || [...states.values()].some(activeInstance))) {
          pollTimer = setTimeout(() => { if (!document.hidden && !refreshAfterDialog) void refreshInstances(true); }, 5000);
        }
      }
    }
  }

  addEventListener('visibilitychange', () => {
    clearTimeout(pollTimer);
    if (document.hidden || !page.session) return;
    if ($('service-dialog').open) refreshAfterDialog = true;
    else void refreshInstances();
  });
  $('service-dialog').addEventListener('close', () => {
    if (refreshAfterDialog && !document.hidden && !$('service-dialog').open) void refreshInstances();
  });
  return {
    refresh: refreshInstances,
    render: renderInstances,
    reset() {
      clearPerformance(); queue.reset();
      filter = 'all'; inbox.hidden = true; progress.textContent = '';
      for (const button of filters.values()) { button.textContent = ''; button.removeAttribute('aria-pressed'); }
      clearTimeout(pollTimer); listBusy = pendingFullRefresh = refreshAfterDialog = false;
      instances.clear(); states.clear(); usage.clear(); historyRecords.clear(); usagePending.clear(); deletionChecks.clear();
    },
    submitting(id, taskId, summary) {
      const previous = instances.get(id), state = states.get(id);
      const entry = { id, taskId, createdAt: Date.now(), summary };
      const pending = { instance: summary, status: 'submitting', canUpdate: false };
      instances.set(id, entry); states.set(id, pending); renderInstances();
      return () => {
        // A concurrent refresh may already have replaced either optimistic value.
        if (instances.get(id) === entry) previous ? instances.set(id, previous) : instances.delete(id);
        if (states.get(id) === pending) state ? states.set(id, state) : states.delete(id);
      };
    },
    setState(id, state) { states.set(id, state); },
  };
}
