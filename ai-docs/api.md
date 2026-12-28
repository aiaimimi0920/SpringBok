# 使用 API key 部署

本页仅说明 `sbk_` 部署 key。管理站等效操作见 [管理 API](management-api.md)，需要独立的永久或限时授权，既有 key 不升级。

此入口供受控脚本或服务端调用 SpringBok；浏览器仍使用管理站的 Cloudflare Access。
API key 可以在已配置的连接、资源与秘密 profile 上计划和提交首次部署、同实例更新，
查询任务、对未领取执行许可且终态失败的 `deploy` / `update` 任务发起受控重新派发，并触发独立验证。它不提供连接或凭据配置、隔离预升级、删除、修复、导入、现场版本登记与已执行任务恢复。
源码实现和本地合成验证不代表线上已启用，也不代表具体应用已完成真实部署验收。

## 管理员配置

先通过正常管理站建立 GitHub、Cloudflare 连接及需要的资源登记、业务秘密 profile。
将独立 HTTPS hostname 路由到同一个 Worker，设置精确 origin `SBA_API_ORIGIN`，不带
末尾斜杠、路径或查询。它必须不同于 `ADMIN_ORIGIN` 和 `SBA_POLICY.runnerOrigin`。
管理 hostname 的 Access 保护保持；不能为管理站增加广泛 Bypass 来开放 API。
独立 API hostname 使用本页的 key 认证，不能对它自动附加浏览器 Access Cookie。

API 需要 `ENABLE_ADMIN=yes`；部署仍受既有连接、SBA 和 connected 执行开关及绑定约束。
通过受控 secret 注入流程设置 `SBA_DEPLOYMENT_API`，严格包含以下四个字段：

| 字段 | 约束 |
| --- | --- |
| ownerActor | 64 位小写十六进制 owner ID，取自已验签的人类管理会话 `ownerId`；不能由 API 客户端选择 |
| keySha256 | 对完整原始 key（含 `sbk_` 前缀）的 UTF-8 字节计算 SHA-256，64 位小写十六进制 |
| issuedAt | 已到达的正安全整数时间，Unix epoch 毫秒 |
| expiresAt | `null` 表示永久 key，不自动过期；限时 key 使用大于当前时间且不超过 issuedAt 后 90 天的安全整数，Unix epoch 毫秒；此字段不可省略 |

客户端原始 key 为 `sbk_` 加 32 字节密码学随机值的 64 位小写十六进制；不能用口令、
示例常量或应用版本生成。服务端只保存 hash，原始 key 仅由客户端秘密存储持有。
一个配置只授权一个 owner；拥有 key 即可对该 owner 的现有连接执行本页允许的部署，
不是单仓库或单实例授权。需要固定实例、固定提交的窄范围委托时，使用
[Access 限时机器委托](integration.md)。空 owner 保险库与已有 owner 隔离，
不会自动继承其他人的连接。不要把 key 传给应用 SBA、写入 URL、公开配置、日志或制品。
API 不直接返回云凭据，但获准部署的固定应用代码仍会在执行端取得其所需云和业务凭据；
应按可选择连接和可部署代码的完整权限范围保管此 key，资源清单不是凭据沙箱。

永久 key 持续有效，直到管理员显式撤销或轮换；它不自动续期，也不因客户端或进程重启
失效。永久 key 泄露后的可用时间没有自然上限，应限制本机文件读取权限并按需撤销。
不要用极远将来时间、`0`、字符串 `"null"` 或省略字段来表示永久。

移除 secret、移除 origin 或使限时授权到期会拒绝后续 API 调用；轮换 hash 或时间窗口使旧
CSRF 和确认凭据失效。它们不取消已接受任务、收回已交付的一次性许可或撤销云供应商凭据。
已接受任务继续保留，可经当前授权或正常管理站核对；不要因 key 到期重建任务。

## 请求与路由

每个请求使用 `Authorization: Bearer sbk_<64位小写十六进制>`，不携带 Cookie、查询参数
或外站 Origin。此入口不提供 CORS；浏览器 fetch 上下文仅接受 `Sec-Fetch-Site: none`。
所有 POST 必须另有 `Content-Type: application/json`、`Origin: <SBA_API_ORIGIN>` 和
`x-csrf-token: <session.csrf>`。先 `GET /api/v1/session` 取得 `csrf`、`ownerId` 及
`authentication: {type: 'deployment-api-key', expiresAt}`；会话不返回 key 或 hash。
永久 key 的会话返回 `expiresAt: null`；这不改变下面部署计划的两分钟确认有效期。

## 交给其他 AI 使用

将 API origin、受限本机凭据文件路径及本页交给受信任的 AI。凭据文件可采用 UTF-8 JSON：

```json
{"origin":"https://deployment-api.example.invalid","apiKey":"<本机秘密存储中的原始 key>","issuedAt":1780000000000,"expiresAt":null}
```

AI 从文件读取 `apiKey` 到内存，只在该精确 HTTPS origin 的 Authorization header 中发送；
不回显密钥、不把它写入 URL、命令行参数、仓库、会话报告或应用输入。读取后先调用
`GET /api/v1/session`，再读取连接、资源与服务索引。文件里的期限是客户端元数据，
实际授权以服务端配置及 session 响应为准；文件存在不代表服务端已启用或 key 仍有效。

密钥提供技术权限，不替代用户对具体服务、版本、目标及部署/更新操作的业务授权。
AI 应在该授权范围内固定 SHA、审阅 plan 并提交；已有任务先查询，UNKNOWN 不重放。
更新时必须从当前服务快照取得 `instance.id` 和 `previousTaskId`，不能猜测或复用旧 head。
只使用下表列出的接口。`restart-*` 限于许可前重新派发，不包含 `resume-*` 准备恢复或连接写入、删除、修复。

## 可用接口

| 方法与路径 | 输入或用途 |
| --- | --- |
| GET /api/v1/session | 获取当前授权的 owner、期限与 CSRF 凭据 |
| GET /api/v1/connections | 当前 owner 的公开连接快照，无凭据 |
| GET /api/v1/resources | 当前 owner 的资源登记快照 |
| GET /api/v1/deployments | 返回 `tasks` 与 `executionEnabled`。`tasks` 按登记顺序从新到旧，每项只有 `taskId` 和 `createdAt`（Unix 毫秒）；查看任务详情用 `state` |
| GET /api/v1/deployments/services | 服务索引 |
| POST /api/v1/deployments/catalog | `{github, cursor}`；github 为 `{id, revision}`，首次 cursor 为 `""` |
| POST /api/v1/deployments/versions | `{github, repository, cursor}` |
| POST /api/v1/deployments/application | `{github, repository, sourceSha}`；null 读取默认分支 HEAD，返回固定 SHA |
| POST /api/v1/deployments/plan | 下文应用读取或部署草稿 |
| POST /api/v1/deployments/submit | 仅 `{taskId, draft, plan, expiresAt, confirmation}` |
| POST /api/v1/deployments/state | `{taskId}`；读取原任务 |
| POST /api/v1/deployments/reconcile | `{taskId}`；核对原派发与认证回执，不重派发 |
| POST /api/v1/deployments/service-state | `{instanceId, reconcile}`，reconcile 为布尔值 |
| POST /api/v1/deployments/verify | `{instanceId, previousTaskId}`，previousTaskId 为所选当前部署 head |
| POST /api/v1/deployments/restart-plan | `{taskId}`；仅限未领取执行许可（`permitId === null`）且首次 run 终态失败的 `deploy` / `update` 任务 |
| POST /api/v1/deployments/restart-submit | 仅 `{taskId, runId, digest, expiresAt, confirmation}`；复用原不可变任务与原账号执行 lane（最多 3 次） |

其他路径、方法及动作拒绝；不能把 `/api/admin` 的其他能力替换前缀后使用。
缺失或错误 key 返回 401；禁用配置、来源或路由越权返回 403；不满足计划、状态或
输入合同通常返回 409，既有部署开关关闭可返回 503。响应不含秘密，不以 HTTP 200
单独判断执行成功。

`submit` 遇到 `409 account-lane-busy` 时，先核对响应 `taskId` 与本次计划一致，再看可选的
`reservation`：`not-attempted` 表示本次请求在登记前停止，`recorded` 表示任务已登记。
前者不排除另一个同票请求已经登记，后者不证明是否已占用部分账户。部署 key 不返回其他任务的
ID（`blockingTaskIds` 为空数组）。缺少诊断、超时或之前有请求未确认时，仍按[原任务排错](validation.md)，不要自动重发。

`service-state` 的可选 `lane.status` 和 `lane.taskIds` 仅报告所查实例本身的通道占用，见[管理参考](management-api.md)。`not-held` 不是账户可用性证明，`unknown` 不可按未占用处理。此字段不增加操作权限。

## 计划、确认与执行

1. 读取连接、资源和应用，固定 40 位小写十六进制 `sourceSha`。目录读取不等于部署授权。
2. 可用 `{action: 'application', github, repository, sourceSha}` 调用 plan，读取 manifest
   与部署声明。github 及资源引用使用服务器刚返回的 `{id, revision}`。
3. 部署草稿包含 `action: 'preview'`、`github`、`repository`、`sourceSha`、`cloudflare`、
   `environment`、`values`、`resources`。这里 preview 表示写入前的计划，并非执行 SBA
   的隔离 preview 动作。v2 由声明创建资源，resources 为空对象；v1 绑定已登记资源。
   v1 资源登记的 checkedAt 必须在五分钟内，计划和首次提交均检查；过期返回
   `resource-listing-expired`。GET 快照不刷新登记，available 也不代表新鲜度。须在管理站
   或用另行授权的管理 API 重新发现并登记，再取当前引用；部署 key 不能自行刷新登记或绕过时效。
   其他账号用 accounts，域名用 domains，业务秘密用 applicationSecrets，初始化管理员
   用 administrator；均沿用管理站合同，仅传引用与公开值，不能传明文秘密。
4. 按实际授权审阅返回的账号、目标、资源、固定应用与执行器及公开配置；
   启用[精确提交预检](validation.md)的候选还要核对 `plan.application.preflight` 的 `sourceSha` 和 `runId`。
   首次提交重新核验，证明变化必须重新生成并审阅计划，客户端不能提供或替换证明。
   `executionEnabled` 为 false 时不能执行。两分钟确认窗口内，从响应中精确取
   `taskId`、`draft`、`plan`、`expiresAt`、`confirmation` 提交。不要整包回传
   `executionEnabled`，也不要改写计划字段。
5. 保存 taskId，先查 state，再按需 reconcile。平台持久化 reservation、执行 lane、
   一次性派发与许可，重复相同提交不会增加执行。网络响应未知时先查询原 taskId，
   不自动重新计划、改 ID 或重发写入。
   支持[持久检查点](lifecycle.md)的应用可在最终回执之前返回 `checkpoints`。先核对 `binding`，
   再按 `events[].event.sequence` 查看阶段；有写入意图但无结束记录时必须核对业务现场。
6. 读取认证回执；`deployed-unverified` 表示已部署但尚未业务验收。独立 verify 仍固定
   所选应用 SHA、版本与配置；新验证 child 使用当前受信执行器，已有 child 保留原 pin。

同实例更新在部署草稿增加 `instance: {id, previousTaskId}`，锁定原连接、仓库、资源与
配置；应用 ID 相同，新版本严格递增且 SHA 不同。update 仍须备份并通过
`backup-created`、`data-preserved` 检查。若 `deploy` 或 `update` 任务因执行器排队超时或
未启动失败而始终未消费一次性执行许可（`permitId === null` 且零秘密交付），在原 GitHub
Run 进入终态失败（`failure` / `cancelled` / `timed_out`）后，可经 `restart-plan` 取得
两分钟签名确认并调用 `restart-submit`（不回传 `instance` 字段）为同一不可变任务重新派发
（最多 3 次，旧 `runId` 永久隔离）。已领取许可或已产出结果的 UNKNOWN、准备失败、冲突与
`preview` / `destroy-preview` / `repair` 的处理方式见[排错指南](validation.md)。此 key 不授予绕过锁或应用
修复权限。应用字段与执行结果见 [部署声明](deployment.md)和
[请求与生命周期](lifecycle.md)。

### 同实例域名迁移

仅用于已受管的单账号 Workers 服务，旧、新应用均为 SBA v3。草稿仍为 `action: "preview"`；
锁定当前 `instance: {id,previousTaskId}`、活动连接、相同环境和更高版本的固定 SHA。
传 `domainMigration: true`、空的 `values`/`resources`，并用 `domains` **逐个选中新地址**：

```json
{
  "server.url": {"resource":{"id":"11111111-1111-4111-8111-111111111111","revision":1},"subdomain":"auth"},
  "server.accountUrl": {"resource":{"id":"11111111-1111-4111-8111-111111111111","revision":1},"subdomain":"account"}
}
```

上面是 `domains` 子对象，示例 ID 要替换为本次读取的 Zone 登记。可替换现有域，或在声明末尾
增加选中的可选域；不能删除目标、轮换秘密、变更 Worker、数据资源、后台初始化或其他公开配置。
计划和提交均重查域名归属与占用。审阅 `plan.operation.domainMigration` 中每个 `{path,from,to}`，
`from: null` 表示此前没有这个目标；只有确认的正式 `update` 会派发，没有新 runner 权限或新实例。
旧域不自动释放给其他实例，即便清理现有服务也不能据此认定历史域可再分配。
成功后按新 head 正常续更。若需改回，必须用更高版本、对原 Zone 单独规划和核验；
未知回执只查原任务，不靠第二个任务重放。若账号执行通道被占、任务已登记但尚未开始，
仅管理站或另行授权的管理 API 可对原 taskId 使用既有准备恢复，再核原 Zone 登记版本、DNS、目标和计划摘要；
部署 key 不获得准备恢复权限。限时机器委托不能选择或接管域名迁移。

实现入口为 `cloud/deployment-key.mjs`；合同与完整合成部署链在
`tests/cloud/deployment-key.test.mjs`。不自动执行本文描述的云配置或业务部署。
