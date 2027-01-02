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
通过受控 secret 注入流程设置 `SBA_DEPLOYMENT_API`，以下四个字段必填。仅在需要时增加 `sshTargets`，不接受其他字段。整个 JSON 最多 2048 个字符。

| 字段 | 约束 |
| --- | --- |
| ownerActor | 64 位小写十六进制 owner ID，取自已验签的人类管理会话 `ownerId`；不能由 API 客户端选择 |
| keySha256 | 对完整原始 key（含 `sbk_` 前缀）的 UTF-8 字节计算 SHA-256，64 位小写十六进制 |
| issuedAt | 已到达的正安全整数时间，Unix epoch 毫秒 |
| expiresAt | `null` 表示永久 key，不自动过期；限时 key 使用大于当前时间且不超过 issuedAt 后 90 天的安全整数，Unix epoch 毫秒；此字段不可省略 |

客户端原始 key 为 `sbk_` 加 32 字节密码学随机值的 64 位小写十六进制；不能用口令、
示例常量或应用版本生成。服务端只保存 hash，原始 key 仅由客户端秘密存储持有。
一个配置只授权一个 owner。普通云部署覆盖该 owner 的现有云连接，SSH 另按目标授权。需要固定实例、固定提交的窄范围云部署委托时，使用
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
只使用本页列出的接口。`restart-*` 限于许可前重新派发，不包含 `resume-*` 准备恢复或连接写入、删除、修复。

## VPS 与 SSH 授权和迁移

升级控制面后，原四字段部署 key 保留原权限和会话格式。管理员通过 Access 在 [VPS 与 Compose](vps.md) 登记并验证直连或 IAP 连接，启用 `ENABLE_CONNECTIONS=yes`、`ENABLE_SSH_PUSH=yes` 及保险库。保留部署 API 原有 SBA 配置和独立域名校验。按同一 owner 的管理站 SSH 记录核对连接 UUID、项目名、应用和回环端口，在原 `SBA_DEPLOYMENT_API` 中增加以下字段，原 key、签发时间和到期时间可保持不变。

```json
{"sshTargets":[{"connection":"00000000-0000-4000-8000-000000000001","project":"sb-example","app":"gateway-standalone","port":4200}]}
```

这是字段示例，不能单独替换整个 secret。只接受 1–10 个精确目标，同一连接和项目不得重复，无通配符。空项目授权意味着允许在该位置首次创建，已有项目只管理平台原实例。变更目标清单使不再匹配的确认票失效。删除整个 `sshTargets` 字段撤销 SSH 能力，不中断已登记任务。配置无效会使部署 key 整体拒绝认证。无需重复网页登录，管理 key 和机器委托不继承此能力。

`GET /api/v1/session` 的 `capabilities.sshCompose` 列出已启用的操作名。字段缺失或数组为空时不要调用 SSH。普通云服务使用 `/api/v1/deployments/services`，SSH Compose 使用 `/api/v1/ssh/services`，节点出站使用原有节点身份和 `/node/v2/vps/execute/`。三者不共享实例或任务 ID。部署 key 不能读写 SSH 凭据、主机指纹、IAP 身份、任意文件或命令，也不能变更连接、轮换密钥、修改网关配置、取消或人工解除失败锁。

### SSH API 合同

下表路径统一以 `/api/v1/ssh/` 开头，POST 沿用上文 Bearer、Origin、CSRF 和 JSON 要求，最多 16384 字节。目标为上面四个字段，父版本为 `instanceId` 和 `previousTaskId`，均在请求顶层。新建时两者均为 `null`，其余情况原样使用服务索引中当前的两个 UUID。`port` 是服务回环端口，与 SSH 登录端口无关。

| 方法和路径 | 请求与结果 |
| --- | --- |
| GET services | 返回 `channel=ssh-compose`、脱敏 `connections` 和精确授权的 `services`。连接只给 UUID、状态、修订号和 `direct` / `iap`。每个服务含目标、仓库、父版本、最后健康回执 `current`、最近任务 `latest`、状态和历史健康摘要 `images`。未首装时 `current` 为空。 |
| POST versions | 目标和父版本。通过 SSH 校验现场容器、镜像 ID、摘要与健康，并返回 `image`、`version` 和 `sourceCommit`，不依赖 GitHub。旧手填摘要可能没有版本记录，优先使用此接口。无法识别的标签返回 `null`，不能用模板提交代替应用提交。 |
| POST releases | Gateway 目标和父版本。返回稳定版 `releases` 及匹配的 `current` 版本。新装可传空父版本。控制面自行读取 GitHub，客户端只需 Deployment API Key，勿传 GitHub 凭据。查询失败时可用 `versions` 独立核对现场版本。 |
| POST plan | 目标、父版本、`action` 和下述镜像选择。`install` 首装，`update` 同实例更新，`rollback` 只传该实例历史健康的另一 `image`，不回退数据。 |
| POST verify | 目标、父版本、`action: "verify"` 和当前 `image`，生成独立核验计划。仍需确认并提交，不重建容器。 |
| POST submit | 只传原样的 `plan`、`expiresAt`、`confirmation` 和 `credentials`。仅 Gateway 首装需两项不同的业务秘密 `{"management":"…","apiKey":"…"}`，各 32–128 位字母数字、下划线或连字符。其余一律 `null`。不得传部署 key。 |
| POST state | 只传该次计划返回的 `taskId`、`instanceId`、`previousTaskId`，即使已有后续版本也要用原三元组。 |
| POST reconcile | 同 `state`。按原任务核对首装、升级、回滚或独立验证的未知结果和现场回执，不重新执行 Compose。管理操作的未决任务由管理员核对。 |

首装和更新只选一种来源。Gateway 稳定版传 `image: null` 和 `release: {tag, commit}`，预览解析固定摘要。经独立审核的固定镜像传 `image: "sha256:…"` 和 `artifact: {tag, commit}`，执行时核对平台、仓库、完整摘要和 OCI 标签，标签不构成签名。两种 `tag` 均形如 `V1.2.3`，`commit` 为 40 位小写十六进制。采用 `.sba/vps.json` 的 HTTP 应用只传 `image: null` 和顶层 `commit`，执行前复核声明。禁止传任意仓库、Compose、环境变量或 SSH 参数。

预览返回顶层任务三元组、`plan`、`expiresAt` 和 `confirmation`。核对 `plan.connection`、`project`、`port`、`profile.id`、`instance`、`head`、`previous`、来源和 `image`，保留原字段顺序。确认有效期最多两分钟且不超过 key 期限。同票重复提交不会重复执行。写前记下三元组，丢响应时先查 `state`。`queued`、`running`、`executing` 只轮询，`unknown` 只核对，不自动重放。`rejected` 表示未开始写入。`current` 是历史健康证据，`latest` 可能未确认，不能推断当前在线。`healthy` 后重新读索引，独立验证也会推进 `previousTaskId`。业务验收另做。

失败任务的版本和摘要表示请求目标。若同一连接和项目最近一次首装尝试使用了不同应用或端口，管理员须先核对并处理原项目或授权另一空项目。不会向新目标披露旧尝试的任务 ID。

### 受管 Nginx 部署

先按 [VPS 站点登记](vps.md)完成管理员绑定。检查 `capabilities.sshNginx` 包含 `nginx`、`services` 返回目标的 `nginx: true`。普通部署 key 沿用原 `sshTargets`、同源和 CSRF。`POST /api/v1/ssh/nginx` 只接受目标和健康父版本，现场核对后返回 `instanceId`、`previousTaskId`、运行镜像 `image`、OCI `commit`、`binding: {site,revision,baseline,versions}` 和 `current: {version,contentEncoding,hash}`。不返回原始配置或诊断。若未绑定、主机策略不匹配或现场漂移，停止并由管理员核对。

以下片段沿用下方示例的 `api` 和 `base`，仅生成从模板 1 到模板 2 的预览。

```js
const live = await api('ssh/nginx', base);
if (live.current.version !== 1 || !live.binding.versions.includes(2)) throw Error('template');
const nginx = {version:2, contentEncoding:true, expectedHash:live.current.hash, commit:live.commit};
const p = await api('ssh/plan', {...base, action:'nginx', image:live.image, nginx});
```

- 仅更新 Nginx 时使用当前摘要和提交，必须实际改变版本。模板 1 固定 `contentEncoding: false`，模板 2 固定 `true`。摘要格式为 `sha256:` 加 64 位小写十六进制。禁止传站点、路径、原文或额外指令。
- 仅更新镜像沿用原请求。联合更新在 `action: "update"` 上增加 `nginx`，其中 `commit` 改为目标 `release.commit`、`artifact.commit` 或 HTTP 声明版本 2 的 `imageCommit`。允许模板不变。审阅 `plan.nginx.binding`、`desired`、`before` 和 `after` 以及镜像、父任务和目标。确认后按原流程提交，`credentials: null`。
- `healthy` 后刷新父任务和现场。独立验收调用 `ssh/verify`，传 `action: "verify"`、当前 `image` 和相同格式的 `nginx`，全部取当前值，仍须提交。核对 `state.nginx.effectiveHash` 与查询结果。`NGINX_CHECK_FAILED` 表示预检失败。`restored` 与 `NGINX_RESTORED` 表示已核实原配置和原服务，健康父任务未推进。任务中的镜像及 `nginx.hash` 仍是请求目标。`unknown` 的生效摘要为空，只用原三元组 `reconcile` 读取原回执并复核现场。无证据时保持阻塞，不重发、不使用普通镜像终止接口。

### Gateway 最小 Node.js 示例

将部署密钥文件路径放入 `SPRINGBOK_KEY_FILE`，内容格式见上文。以下代码保存为 `.mjs`，只查询指定实例。将 origin 和 UUID 换为独立核准值，避免把密钥发往错误站点。

```js
import { readFile } from 'node:fs/promises';
const origin = 'https://deployment-api.example.invalid';
const secret = JSON.parse(await readFile(process.env.SPRINGBOK_KEY_FILE, 'utf8'));
if (secret.origin !== origin || !/^sbk_[0-9a-f]{64}$/.test(secret.apiKey)) throw Error('credential');
let csrf;
async function api(path, body) {
  const headers = { authorization: 'Bearer ' + secret.apiKey };
  if (body) Object.assign(headers, { origin, 'content-type':'application/json', 'x-csrf-token':csrf });
  const r = await fetch(origin + '/api/v1/' + path, { method:body ? 'POST' : 'GET',
    headers, redirect:'error', body:JSON.stringify(body), signal:AbortSignal.timeout(60000) });
  if (!r.ok) throw Error(path + ' HTTP ' + r.status);
  return r.json();
}
const session = await api('session');
csrf = session.csrf;
if (!session.capabilities?.sshCompose?.includes('services')) throw Error('SSH disabled');
const id = '00000000-0000-4000-8000-000000000002';
const s = (await api('ssh/services')).services.find(x => x.instanceId === id && x.app === 'gateway-standalone');
if (!s) throw Error('target');
const { connection, project, app, port, instanceId, previousTaskId } = s;
const base = { connection, project, app, port, instanceId, previousTaskId };
console.log(await api('ssh/versions', base));
```

获准更新时，用 `await api('ssh/releases', base)` 选择已批准的 `release`，再调用 `const p = await api('ssh/plan', {...base, action:'update', image:null, release})`。核准精确提交、摘要及上述绑定并保存任务三元组后，在同一进程执行 `await api('ssh/submit', {plan:p.plan, expiresAt:p.expiresAt, confirmation:p.confirmation, credentials:null})`。按 `await api('ssh/state', {taskId:p.taskId, instanceId:p.instanceId, previousTaskId:p.previousTaskId})` 轮询。不要打印票、请求头或业务秘密。

## 可用接口

| 方法与路径 | 输入或用途 |
| --- | --- |
| GET /api/v1/session | 获取当前授权的 owner、期限与 CSRF 凭据 |
| GET /api/v1/connections | 当前 owner 的公开连接快照，无凭据 |
| GET /api/v1/resources | 当前 owner 的资源登记快照 |
| GET /api/v1/deployments | 返回 `tasks` 与 `executionEnabled`。`tasks` 按登记顺序从新到旧，每项只有 `taskId` 和 `createdAt`（Unix 毫秒）；查看任务详情用 `state` |
| GET /api/v1/deployments/services | 普通云服务索引。授权 SSH 目标另见上文 `GET /api/v1/ssh/services` |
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
