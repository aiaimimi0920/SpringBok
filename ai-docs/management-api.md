# 用代码操作管理站

`/api/v1/admin` 面向受信任的服务端脚本。它与正式管理站共用业务处理器、功能开关、限额、版本检查和确认流程，覆盖服务、资源、设置与历史页的服务端操作。纯本地筛选、弹窗和文件保存由调用者处理。不是静态站、节点执行通道或控制面发布接口。源码支持不代表线上已启用。

只需部署和查询时优先用 [部署 key](api.md)。管理 key 能为一个 owner 修改连接、写入秘密、批准节点加入、部署和删除服务，不能用来替代只读凭据。不要把它放到浏览器、应用仓库、SBA 输入、命令行参数、URL、日志或制品中。拥有技术权限不代表获准执行具体业务操作。

## 单独启用和撤销

管理 key 不提供 SSH 连接或 Compose 部署接口。管理员通过 Access 管理连接，云端脚本使用显式配置 `sshTargets` 的[普通部署 key](api.md)访问 `/api/v1/ssh/services`，不从管理站云服务索引推断 VPS 状态。

`ENABLE_ADMIN=yes`，按部署 key 文档设置独立的精确 HTTPS `SBA_API_ORIGIN`，不得与 `ADMIN_ORIGIN` 或 `SBA_POLICY.runnerOrigin` 共用，不改管理站 Access 保护。无需启用部署 key。通过受控的 Worker secret 流程设置 `SBA_MANAGEMENT_API`，JSON 只含以下字段：

| 字段 | 值 |
| --- | --- |
| ownerActor | 已验签管理会话的 `ownerId`，不能由调用者指定 |
| keySha256 | 完整客户端 key 的 UTF-8 SHA-256，包括 `sbm_` 前缀 |
| proofKey | 独立生成的 32 字节随机值，仅服务端持有，用于会话和确认签名 |
| issuedAt | 已生效的正整数 Unix 毫秒 |
| expiresAt | `null` 表示永久授权，不自动过期；限时授权使用未来的安全整数 Unix 毫秒，距 issuedAt 最多 24 小时 |

永久授权在 `SBA_MANAGEMENT_API` 中显式写 `"expiresAt": null`。省略字段、字符串 `"null"` 和 `0` 均无效。会话的 `authentication.expiresAt` 和 Node 客户端的 `api.expiresAt` 都返回 `null`，重启后无需续期。已有的限时授权不会自动转为永久。切换授权期限后要重新获取会话和操作确认；永久授权不会延长部署计划的两分钟确认窗口。

前三项是互不相同的 64 位小写十六进制字符串。客户端 key 是 `sbm_` 拼接另一个独立的 32 字节安全随机值的小写十六进制。不要复用部署 key 的随机值。移除 secret 或轮换为新的密钥对可撤销后续访问，不取消已受理任务。原 `sbk_` 和 Access 机器委托都不能调用此入口。

## 只读示例

在仓库根目录使用 Node.js 22+ 的 ES 模块，配置从受限秘密存储注入。下例读取索引和第一个实例的状态，不请求部署。客户端拒绝重定向、核对预期 owner、自动附带 CSRF，不自动确认或重试。

```js
import { openManagementClient } from './src/management-client.mjs';
const api = await openManagementClient({
  origin: process.env.SBA_API_ORIGIN,
  apiKey: process.env.SBA_MANAGEMENT_KEY,
  ownerId: process.env.SBA_OWNER_ID,
});
const { services } = await api.get('/deployments/services');
console.log(services.length);
if (services.length) {
  const state = await api.post('/deployments/service-state', {
    instanceId: services[0].id, reconcile: false,
  });
  console.log({ status: state.status ?? state.job?.status ?? 'unknown',
    receipt: state.job?.result?.status ?? null, verification: state.verification?.status ?? null });
}
```

直接使用 HTTP 时，每次发送 `Authorization: Bearer sbm_<64位小写十六进制>`。不带查询、Cookie、Access 断言或浏览器跨站上下文。先 `GET /api/v1/admin/session`，核对 `ownerId`、`authentication.type` 为 `management-api-key` 及 `authentication.expiresAt`；`adminOrigin` 是节点加入地址。所有 POST 另带 `Origin: <SBA_API_ORIGIN>`、`Content-Type: application/json`、`x-csrf-token: <session.csrf>`。不能跨密钥或借用浏览器确认。

以下路径相对 `/api/v1/admin`。`session.routes.GET` 和 `session.routes.POST` 是支持的路由，不表示已启用；`GET /state` 查看开关，执行前再核对 `executionEnabled` 和实例的 `can*`。下列字段列表不是额外包装层，传 JSON 对象，不附加未声明字段。

## 可选的控制面恢复索引

只有管理 key 可读 `GET /api/v1/admin/recovery-snapshot`。默认关闭，需单独批准 `ENABLE_RECOVERY_SNAPSHOT=yes`，同时开启管理、连接、SBA 和连接部署，配置有效格式的保险库密钥。启用后此路径出现在 `session.routes.GET`；未启用返回 403，读取失败或超限返回 409，不返回截断结果。它不接受 owner 或账号选择参数，也不授予部署 key 或浏览器新的权限。

版本 1 包含 `owner`、毫秒时间 `startedAt`/`completedAt`、`vault`（连接标识及目标、资源登记、导入 ID、部署与实例摘要）和 `locks`（逐账号或 GitHub 作用域的本 owner 占用、删除、活跃任务及资源键）。不含凭据、密文、SSH 配置或完整任务回执。范围由保险库中的 Cloudflare 连接与部署记录推导，不能发现孤立对象。跨对象读取不是同一事务；最多 64 个作用域、每列表 8192 行、总计 8 MiB。

在可信本机从秘密存储注入上例的三个环境变量，另用独立的 `SPRINGBOK_SNAPSHOT_KEY`（32 字节随机值，64 位小写十六进制）加密。`node scripts/control-snapshot.mjs export <新文件>` 只创建新文件，回读校验后报告数量。`node scripts/control-snapshot.mjs verify <文件>` 仅需预期 `SBA_OWNER_ID` 和快照密钥，离线验签与核对结构。HTTP 响应是敏感 JSON，不能记入日志；本机写入的是 AES-256-GCM 密文。此索引用于人工核对，不能据此恢复密钥、清锁或自动重放。

## 连接、资源与秘密

`GET /connections` 和 `GET /resources` 取当前连接、登记和 profile 引用，不返回秘密明文。下表均为 POST，除列出的字段还须带 `action`。新建时 `id` 用新 UUID；修改时从快照读取目标 `id`、`revision`。

| 路径 | action | 其余字段 |
| --- | --- | --- |
| /connections | connect | `id, name, provider, token, accountId`，GitHub 的 accountId 为空字符串 |
| /connections | create | `id, name, provider, target, token`，显式目标 |
| /connections | verify、disable | `id, revision` |
| /connections | rotate | `id, revision, token` |
| /connections | use-repository | `id, revision, repository` |
| /resources | inventory、discover | `connectionId, kind, cursor`，首页空字符串；登记须用 discover 返回的列表 |
| /resources | register | `connectionId, kind, listingId, resourceId`，绑定刚发现的项目 |
| /resources | usage | `connectionId, kind` |
| /resources | budget | `connectionId, connectionRevision, kind, revision, value`，预算版本取自 usage，金额乘十亿取整，清除用 null |
| /resources | admin-profile | `id, email, password` |
| /resources | admin-override | `id, profile, password`，profile 是原引用 |
| /resources | application-secrets | `id, repository, applicationId, values`，可选 `label`；values 是秘密名到值的映射 |
| /resources | disable-application-secrets | `id, revision` |

## 部署与恢复

使用上面的管理会话。将 [部署接口表](api.md) 中的 `/api/v1/deployments` 换成 `/api/v1/admin/deployments`，即可读取任务、查询版本、计划、提交、核对及独立验证。

`GET /deployments/services` 返回实例索引。对选中的 `id` 调用 `POST /deployments/service-state`，传 `{instanceId: id, reconcile: false}`。`history` 只列任务摘要；查看某次任务的详情用 `POST /deployments/state` 传 `{taskId}`。导入实例可以没有 taskId，不能把实例 ID 当作任意一次更新的任务 ID。

以下操作都用 POST。计划和确认须使用同一授权，在两分钟内核对目标、资源、版本和风险。`canResume`、`canRestart`、`canSupersede` 只表示可以申请核验，不保证计划通过。见[排错指南](validation.md)。

`submit`、`resume-plan`、`resume-submit` 返回通道冲突时，客户端抛出的错误保留 `status: 409` 和 `code: 'account-lane-busy'`。
若收到与请求匹配的完整诊断，还可读 `taskId`、`reservation`（本次未尝试登记 `not-attempted` 或已登记 `recorded`）和 `blockingTaskIds`。
阻塞列表是检查当时同一 owner 的部署任务 ID，去重后最多 4 个；可逐项用 `/deployments/state` 核对。其他 owner、删除操作或登记后才发生的抢占可能没有可列出的 ID，空数组不代表通道空闲。恢复针对已登记任务，不返回 `not-attempted`。

### 集中处理异常任务

管理站的服务页按当前实例汇总待处理项。筛选“未确认”“占用通道”“恢复候选”“待验证”或“失败”可直接使用原实例上的核对、恢复或验证操作，仍按原权限与确认流程执行。单个实例可命中多类，待处理总数去重。排队未登记的请求单独列出。切换筛选不发请求；“刷新状态”重读索引并核对各实例，后台定时刷新仍只读活动项。

`service-state` 返回的 `lane.status` 描述该实例是否持有通道：`held` 为至少持有一个，`not-held` 为本实例未持有，`unknown` 为无法完整读取。`lane.taskIds` 只列当前所有者、当前实例实际持有通道的任务或删除操作 ID，可能是交接前的父任务，不能直接当作恢复目标。未开始删除的导入实例可没有 `lane`。没有持有记录不表示账户空闲；其他实例、其他所有者或并行槽位仍可能限制提交。

### 确认前体检

首装或升级时，管理站自动在 `POST /deployments/plan` 的 `action: 'preview'` 请求中附加 `healthCheck: true`。管理 API 可选同一字段，受限部署 key 与自动化不支持。省略时保留原计划协议；不能传 `false`。体检不登记任务、不占通道、不派发工作流。精确计划本身不成立（如缺必需构建证明）仍报原错误，不生成确认票。

返回的 `checks` 包括：

- `connections`：逐角色 `{role, status}`，读取结果为 `readable` 或 `unconfirmed`。`writeAccess: 'untested'`，不试写。
- `resources`：SpringBok 已登记的归属为 `clear`、`conflict` 或 `unconfirmed`；`lane` 为 `free`、`busy` 或 `unconfirmed`。不保证云上不存在未登记资源。
- `build`：`not-required`、`passed`（精确提交预检）或 `artifacts`（另核验构建索引）。`executor`：执行仓库、工作流和固定标签为 `ready`、`disabled`、`mismatch` 或 `unconfirmed`，不代表有空闲 runner。

`checks.blocked` 为真时 `confirmation: null`，不可提交或排队。仅通道繁忙不阻断签票。还须检查 `executionEnabled`；提交时只取原五个字段 `taskId, draft, plan, expiresAt, confirmation`，不要回传 `checks` 或把 `healthCheck` 加回 `draft`。体检是快照，不替代提交时的计划复核和原子占用。

### 限时排队与部署操作

管理站在普通首装或升级体检发现通道繁忙或提交遇到 `not-attempted` 时可选排队。管理 API 也可在确认票有效期内显式调用 `POST /deployments/queue`，传 submit 的五个字段加 `maxWaitSeconds: 900`。这是单独授权后台在 15 分钟内自动登记该精确计划，不延长原 submit 票；管理授权更早到期则以其为准。关闭页面不取消。受限部署 key、自动化、修复与恢复不支持。即使最初省略体检，出队登记前也会执行体检，阻断时转 `review`。

`POST /deployments/queue-list` 传 `{}` 返回 `queue`，含 `taskId, repository, version, environment, queuedAt, deadline, status`。同一所有者最多 8 个等待项；账户重叠按入队顺序，独立账户可先行。等待不占通道或实例，其他即时提交仍可能抢先。仅保存加密的复核输入（上限 16000 字节）与索引，不保存确认票。轮到时重新核对授权配置、连接、资源时效和计划摘要。`waiting` 可用 `POST /deployments/queue-cancel` 传 `{taskId}` 取消；`expired` 或 `review` 代表未登记、需重新预览，同一接口可标已阅。取消不恢复旧票。队列操作响应丢失时先查队列和原任务，不能另建任务重发。登记与出队同时生效；此后以原任务状态为准，不自动重派，也不能再取消排队。

| 路径 | 输入和确认 |
| --- | --- |
| /deployments/queue | 普通部署确认字段与 `maxWaitSeconds: 900`，明确允许后台自动登记 |
| /deployments/queue-list、/deployments/queue-cancel | 分别传 `{}`、`{taskId}`，仅管理端 |
| /deployments/plan | 隔离预升级 `{action:'rehearse', instanceId, previousTaskId, sourceSha, environment}`；清理预览 `{action:'destroy-preview', instanceId, previousTaskId}`；修复 `{action:'repair', instanceId, previousTaskId, sourceSha, repairId}` |
| /deployments/plan | 替换未启动的升级 `{action:'supersede', instanceId, previousTaskId, sourceSha}`。`previousTaskId` 是要跳过的当前任务，`sourceSha` 是最终版本的 40 位小写提交 SHA。仅限管理授权。 |
| /deployments/submit | 仅回传 `taskId, draft, plan, expiresAt, confirmation`，不传 executionEnabled |
| /deployments/resume-plan、/deployments/resume-submit | `{taskId}` 查询未初始化的原准备记录；审阅后去掉 `instance`，回传 `taskId, digest, expiresAt, confirmation` |
| /deployments/restart-plan、/deployments/restart-submit | `{taskId}` 核实未领许可且首次 run 终态失败；去掉 `instance`，比 resume 多回传 `runId`。管理授权也可处理符合条件的预览、清理预览、修复；最多三次重派 |
| /deployments/import-preview、/deployments/import-submit | `{github, repository, sourceSha, cloudflare, components}`，components 将点分的目标路径映射到 Worker 名；核对后原样回传候选响应，不把声明版本当作已部署版本 |
| /deployments/observe-plan、/deployments/observe-submit | `{instanceId, previousTaskId}`，独立验证通过后登记现场观察，不改原未知回执；回传 `operationId, plan, expiresAt, confirmation` |
| /deployments/performance | `{}` 只读，仅管理权限，按当前 owner 最近 32 条任务索引汇总。返回 `scanned`、`available`、`included`、`unavailable` 和 `projects`，见[统计口径](lifecycle.md)。 |
| /deployments/preflight | `{github,repository,sourceSha}` 仅管理员、显式启用后按受保护标签调度或读取精确构建，返回 passed、pending、dispatched、failed 或 unconfirmed。见[预检约束](validation.md)。 |
| /deployments/inspect | `{instanceId, previousTaskId}` 核对已停止的原执行器及业务资源。见[阶段恢复](lifecycle.md)。`plan` 输入 `{action:"recover",instanceId,previousTaskId,mode,evidenceDigest}`，重新审阅后按原 `submit` 提交；不向部署 key 或受限自动化授权。 |
| /deployments/retire-plan、/deployments/retire-submit | 同上四个确认字段，计划输入 `{instanceId, previousTaskId}`；退役不是云删除 |
| /deployments/delete-plan、/deployments/delete-submit | `{instanceId, previousTaskId}`，导入实例的 previousTaskId 为 null；上述四个确认字段还必须加布尔 `acceptUnverifiedReferences`，只有明确接受未核实引用风险时才传 true |
| /deployments/delete-reconcile | `{instanceId, operationId}`，只读核对云端，不再次发出删除 |

### 跳过未执行的中间版本

普通升级可以直接选择更高版本。如果中间版本已经登记且 `service-state` 返回 `canSupersede: true`，可用管理站的“替换升级”或上述 `supersede` 计划。确认前核对 `plan.supersedes` 的 `taskId`、`digest`、`application`，以及 `plan.operation.previousTaskId` 指向的实际成功任务。两者不应相同。检查新版本、预检、资源和配置，再按标准 `submit` 确认。不要先恢复中间版本。

已派发但未领许可的失败升级另有一条仅限管理 API 的路径，不依赖管理站的 `canSupersede`。先 `reconcile`，确认实例头为 `unknown`、`SBA_RUN_UNCONFIRMED` 且无许可和结果，向 `plan` 提交 `{action:'supersede', instanceId, previousTaskId, sourceSha, runId}`。`previousTaskId` 是失败任务，`runId` 是该任务首次派发的正整数运行 ID。只适用于单账号、独立 Worker 与域名、无附加资源和业务秘密的普通升级。核对 `plan.supersedes.run` 中的 `runId`、`requestDigest`、`executorSha` 和 `conclusion: 'failure'`。计划与提交都须通过 GitHub 核验；取消、超时、已重启、已有检查点或许可均不可替换。提交中断且原任务仍为实例头时，若见 `SBA_UPDATE_FENCED`，按 `attempts` 中的原 `runId` 重新申请计划，不重启原任务。

新计划仍执行 `update`。旧任务的 `state` 返回 `status: 'superseded'`、`job: null`、`supersededBy` 和 `supersededAt`（毫秒）；已派发的失败证据保留在 `attempts`。`history` 中新任务的 `supersedes` 是旧任务 ID。被替换不等于新版本部署成功，须核对新任务的认证回执。详见[生命周期](lifecycle.md)。

## 目录、加入和历史

- `GET /servers`、`GET /services` 读取目录，共用 revision。POST 同路径，每次操作带新 UUID `id`、当前 `revision` 和 `action`。`create` 带 `name`（服务另带 `serverId`）；`rename` 带目标 `serverId` 或 `serviceId` 和 `name`；`archive` 只加目标 ID。目录服务不是部署实例。
- `await api.prepareEnrollment(serverId, revision)` 在本机生成 `{seed, authorization}`。先私密保存 seed，再将 authorization 的 `id, revision, serverId, challengeDigest` 发送至 `POST /enrollments`。不要上传 seed 或挑战明文；节点使用 seed 内的管理 origin，不使用 API key。
- `GET /enrollments/{serverId}` 查加入状态；`POST /enrollments/reconcile` 传 `{serverId, enrollmentId}`。`GET /nodes/{serverId}/heartbeat` 和 `GET /nodes/{serverId}/telemetry` 读取心跳和采样。
- 固定 SBA：`GET /sba/state`，`POST /sba/preview` 传 `{taskId}`，核对后原样 `POST /sba/submit`；`POST /sba/reconcile` 传 `{taskId}`。历史夹具：`POST /preview` 传 `{id, revision}`，核对后原样 `POST /submit`。不开放机器专用恢复、任意命令或节点探针。

无效 key 返回 401，未配置、来源不符或路由越权返回 403；业务开关、冲突或校验失败沿用原处理器状态及错误码。HTTP 200 只说明收到响应。写入超时或回执未知时，保存原任务或操作 ID，先读状态再核对，不根据可访问性、单次 HTTP 成功或 GitHub 绿灯重放任务。客户端不会打印请求体或自动重试。
