import { formatAmount, resourceLabels } from './resource-model.mjs';
import { deploymentConflict } from './deployment-conflict.mjs';

export const serviceErrors = new Map([
  ['domain-registration-stale', '域名登记已变化，请重新选用域名'],
  ['domain-zone-read-failed', '无法读取所选域名，请检查 Cloudflare 连接的 Zone 读取权限'],
  ['domain-zone-mismatch', '所选域名的账户、名称或启用状态已变化'],
  ['domain-dns-read-failed', '无法核对 DNS，请检查 Cloudflare 连接的 DNS 读取权限'],
  ['domain-dns-not-empty', '所选子域名已有 DNS 记录，请更换子域名'],
  ['email-routing-read-failed', '无法读取邮件路由，请检查 Cloudflare 读取权限'],
  ['email-routing-zone-mismatch', '收信根域与 Cloudflare 账户不匹配'],
  ['email-routing-not-ready', '所选根域的 Email Routing 尚未就绪'],
  ['email-routing-rule-unsupported', '当前 catch-all 配置不受支持'],
  ['email-routing-occupied', '收信路由已被占用或归属已变化'],
  ['connection-unavailable', '所选连接已失效、已停用或版本过期，请重新核验连接'],
  ['resource-listing-expired', '云资源目录已超过 5 分钟有效期，请重新读取资源'],
  ['account-lane-busy', '该云账户存在在途或待处理任务，当前执行通道已占用'],
  ['resource-identity-conflict', '目标 Worker、域名或存储已被其他实例占用'],
  ['version-not-newer', '候选版本必须高于当前已部署版本且提交 SHA 不同'],
  ['declaration-incompatible', '候选版本部署声明、运行环境或绑定配置与当前实例不兼容'],
  ['capacity-limit-reached', '资源或任务登记数量已达上限'],
  ['github-upstream-unavailable', '无法从 GitHub 读取该提交的应用声明，请检查提交与仓库权限'],
  ['preflight-policy-invalid', '构建预检策略无效或仓库未登记'],
  ['preflight-required', '该提交缺少构建预检记录'],
  ['preflight-unavailable', '无法读取构建预检工作流或运行记录'],
  ['preflight-workflow-mismatch', '构建预检与受信工作流或提交不匹配'],
  ['preflight-not-passed', '该提交的构建预检尚未通过'],
  ['preflight-expired', '构建预检已过期或时间无效'],
  ['build-proof-unavailable', '可信构建产物缺失或身份不匹配'],
]);

export function serviceRequestError(status, path, taskId, result) {
  const conflict = deploymentConflict(status, path.replace(/^\/api\/admin\//, '/'), taskId, result);
  if (!conflict) return new Error(serviceErrors.get(result?.error) ?? (path.endsWith('/plan') ? '计划校验失败：检查版本兼容性、连接、资源与公开配置' : '读取或操作未确认，请检查连接权限与平台状态'));
  const outcome = conflict.reservation === 'not-attempted' ? '本次提交未登记' : `任务 ${taskId} 已登记，请核对原任务`;
  const blockers = conflict.blockingTaskIds.length ? `。占用任务：${conflict.blockingTaskIds.join('、')}` : '';
  return Object.assign(new Error(`执行通道已占用，${outcome}${blockers}`), conflict);
}

export const statusText = status => ({
  loading: '正在读取', submitting: '正在提交', dispatching: '正在派发', dispatched: '等待执行',
  'dispatch-unknown': '派发未确认', running: '部署中', succeeded: '部署成功',
  'deployed-unverified': '已部署，待验证', failed: '部署失败', unknown: '结果未确认',
  'preparation-unconfirmed': '准备未确认', unavailable: '读取失败', imported: '已导入', deleted: '已删除',
  deleting: '正在删除', 'delete-unknown': '删除未确认',
}[status] ?? '状态未知');
export const statusTone = status => status === 'succeeded' ? 'success' : status === 'failed' || status === 'unavailable' ? 'error' :
  ['unknown', 'dispatch-unknown', 'deployed-unverified', 'preparation-unconfirmed', 'delete-unknown'].includes(status) ? 'warning' : 'info';

export const activeJob = status => ['dispatching', 'dispatched', 'dispatch-unknown', 'running'].includes(status);

// Group current instance heads only. Verification is independent of the parent receipt.
export function attentionGroups(state) {
  if (!state) return [];
  const status = state.status ?? state.job?.status;
  if (['deleted', 'retired', 'superseded', 'loading', 'submitting'].includes(status)) return [];
  if (status === 'unavailable') return ['uncertain'];
  const groups = [], verification = state.deletion ? null : state.verification;
  const uncertain = ['preparation-unconfirmed', 'dispatch-unknown', 'unknown', 'delete-unknown'].includes(status);
  if (uncertain || !status || state.lane?.status === 'unknown' || (verification && verificationStatus(verification.status).tone === 'warning')) groups.push('uncertain');
  if (state.lane?.status === 'held') groups.push('held');
  if ((uncertain || status === 'failed' || status === 'dispatched') &&
      (state.canResume || state.canRestart || state.canRepair || state.canInspect || state.canSupersede || state.canReconcileDeletion)) groups.push('recovery');
  if ((status === 'deployed-unverified' && verification?.status !== 'succeeded') || activeJob(verification?.status)) groups.push('verify');
  if (status === 'failed' || verification?.status === 'failed') groups.push('failed');
  return groups;
}

export function verificationStatus(status) {
  if (status === 'succeeded') return { label: '可用性已验证', detail: '通过', tone: 'success' };
  if (status === 'failed') return { label: '验证失败', detail: '未通过', tone: 'error' };
  if (status === 'dispatch-unknown') return { label: '验证派发未确认', detail: '派发未确认', tone: 'warning' };
  if (activeJob(status)) return { label: '验证中', detail: '进行中', tone: 'info' };
  return { label: '验证结果未确认', detail: '未确认', tone: 'warning' };
}

// Keep the last receipts for diagnostics, never the previous response's action grants.
export function unavailableService(state) {
  const snapshot = { ...state, status: 'unavailable', testUrls: [] };
  delete snapshot.lane;
  for (const key of Object.keys(snapshot)) if (/^can[A-Z]/.test(key)) snapshot[key] = false;
  return snapshot;
}

export const valueAt = (root, path) => path.reduce((value, key) => value && Object.hasOwn(value, key) ? value[key] : undefined, root);
export function newerVersion(next, previous) {
  const valid = value => typeof value === 'string' && /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(value);
  if (!valid(next) || !valid(previous)) return false;
  const left = next.split('.').map(Number), right = previous.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i];
  return false;
}
export function boundResources(instance) {
  const resources = Object.values(instance?.resources ?? {}).map(row => ({ kind: row.kind, id: row.remoteId, name: row.name, connectionId: row.connectionId ?? instance?.connections?.cloudflare?.id, accountId: row.accountId ?? instance?.accountId }));
  for (const target of instance?.targets ?? []) if (target.kind === 'worker') resources.push({ kind: 'worker', id: target.value, name: target.value, accountId: target.accountId ?? instance?.accountId,
    connectionId: Object.values(instance?.accounts ?? {}).find(account => account.accountId === target.accountId)?.connection.id ?? instance?.connections?.cloudflare?.id });
  return [...new Map(resources.map(row => [row.accountId + '/' + row.kind + '/' + row.id, row])).values()];
}
export function resourceMetrics(instance, resource, usage) {
  const connectionId = resource.connectionId ?? instance.connections?.cloudflare?.id;
  const source = connectionId ? usage.get(connectionId + '/' + resource.kind) : null;
  const fallback = { id: resource.kind === 'worker' ? 'requests' : 'storage', label: resource.kind === 'worker' ? '请求' : '存储', unit: resource.kind === 'worker' ? 'requests' : 'bytes', periodLabel: '时间未知' };
  return (source?.metrics?.length ? source.metrics : [fallback]).map(metric => {
    const sample = source?.samples?.[resource.id]?.[metric.id];
    return { label: metric.label, periodLabel: metric.periodLabel, observedAt: sample?.observedAt ?? null,
      text: formatAmount(sample?.value, metric.unit) + (sample?.value == null ? '' : !sample.complete ? ' · 部分' : metric.estimated ? ' · 估算' : '') };
  });
}
export function resourceCountText(instance) {
  const counts = new Map(); for (const row of boundResources(instance)) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => `${resourceLabels[kind]} ×${count}`).join(' · ') || '—';
}
export function confirmedVersion(state) {
  const job = state?.job, previous = state?.instance?.previous;
  if (state?.status === 'deleted' || job?.request?.context?.cleanup) return null;
  if (['succeeded', 'deployed-unverified'].includes(job?.status)) return { version: job.request.applicationVersion, sourceSha: job.request.sourceSha };
  if (['repair', 'recover'].includes(state?.instance?.action)) return null;
  return previous ? { version: previous.applicationVersion, sourceSha: previous.sourceSha } : null;
}
