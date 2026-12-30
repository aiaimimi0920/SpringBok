# 验证与常见问题

## 离线合同检查

在 SpringBok 仓库根运行 Node.js 22；以下命令不联网、不创建云资源。示例检查只读取文件；文档测试在 Windows 还会执行仅返回 failed 的教学 PowerShell 入口，不执行云写：

```sh
node pages/check-example.mjs
node --test pages/docs.test.mjs
```

检查自己的应用时，传入包含 `.sba` 的仓库根目录。检查器校验两份声明的版本、字段与秘密名称是否一致，并确认入口是 `.sba` 内的普通文件。它不运行脚本，也不验证云权限。只有内置示例还会校验 `request.json` 和示范失败回执。

```sh
node pages/check-example.mjs /absolute/path/to/your-service
```

教学文件包含合法 v3 manifest、v2 deployment、一个公开请求样例及 PowerShell 入口。入口只返回 failed / EXAMPLE_NOT_IMPLEMENTED，不执行云写，不为尚未实现的动作生成成功。需要在自己的仓库替换实现，不能直接拿它部署生产。

## 确认前体检未通过

先看[管理计划的检查结果](management-api.md)。连接读取未确认时检查所选账户、仓库和授权；执行器不匹配时核对仓库 ID、工作流 ID 与路径、提交标签指向，不要改用浮动分支。归属冲突时核对实例、环境和资源，已有实例应从原实例升级。仅通道忙可选择排队。读取成功不证明写权限、工作流派发权限或 runner 容量；排队复核失败不等于部署失败。

## 连接部署的精确提交预检

控制面可设置 `SBA_PREFLIGHT_POLICY`（JSON 字符串）。建议正式环境采用 `required`，未登记仓库也拒绝。分批迁移用 `selected`，仅登记的仓库强制执行；完全不设置沿用原行为。空字符串、未知字段、重复仓库名（忽略大小写）或 ID 均拒绝；每份策略登记 1–100 个仓库。示例值须替换：

```json
{"mode":"required","repositories":[{"repository":"example/service","repositoryId":123,"workflowId":456,"workflowBlobSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}
```

仅 `selected` 的仓库条目可额外声明 `"environment":"pilot"` 或 `"environments":["pilot","prod"]`，两者互斥。数组限 1–32 个互不重复的完整环境名（`[a-z][a-z0-9-]{1,62}`），不是前缀、通配符或权限边界。两者均省略时仍覆盖该仓库所有环境；`required` 不接受这两个字段。先部署兼容控制面，再变更策略。目标环境内即使候选没有 `pipeline` 也要预检。其他环境继续允许未声明 `pipeline` 的旧应用按原流程维护，声明了 `pipeline` 则报 `preflight-required`，不得降级重编。按实际部署目标匹配，预升级使用独立测试环境，修复与恢复使用已有计划环境。预检调度与发布器核对的是仓库和提交，不授予任何环境的部署许可。

1. 运维者审阅应用仓库 `.github/workflows/sba-preflight.yml` 及其调用的脚本、依赖和工具链。必须校验所选提交与实际检出的 HEAD 一致，按正式环境构建，关键步骤不能条件跳过或忽略失败。禁止生产凭据、写权限、OIDC、持久化检出凭据及不可信缓存。固定依赖版本。用 `git rev-parse <approved-sha>:.github/workflows/sba-preflight.yml` 取 **Git blob SHA**，不是提交 SHA；工作流变更后需重新审阅。两个数字分别是应用仓库和该工作流的 GitHub ID。
2. 默认在目标提交独立执行该工作流。平台通过应用 GitHub 连接读取 Git 树与 Actions 记录（需要 Contents、Actions 读取权限），不会向其传递部署秘密。平台核验的是指定工作流的运行结果，不能仅凭成功状态证明每个脚本都正确执行或仓库未自行注入秘密。
3. 新建、升级、预升级和修复候选在计划和首次提交时均检查：普通文件及固定 blob、同仓库和提交、指定工作流按 `workflow_dispatch` 和 `head_sha` 查询的首条记录、首次尝试、无关联 PR、创建不超过 24 小时且已成功。普通 CI、重跑、排队及失败不算通过，不向前寻找旧成功。计划摘要绑定 `repositoryId`、`workflowId`、`workflowBlobSha`、`sourceSha`、`runId`、`createdAt`（毫秒）。
4. HTTP 409：`preflight-policy-invalid` 为策略或登记错误，`preflight-unavailable` 为无法安全读取，`preflight-workflow-mismatch` 为身份或文件不匹配，`preflight-required` 为缺记录，`preflight-not-passed` 为未通过，`preflight-expired` 为时间无效。提交前证明变化也会使原计划失效。只读目录、已接收任务的准备恢复和独立验证、原预览清理以及旧固定策略通道不会重新选择构建证明。

### 由管理站调度

仅在仓库已保护不可移动的轻量标签 `sba-preflight-<40位提交SHA>`、固定工作流且该 GitHub 连接另外有 Actions 写权限时，才配置 `ENABLE_SBA_PREFLIGHT_DISPATCH=yes`。管理站“构建预检与计划”或[管理 API](management-api.md)的 preflight 在缺证明或成功证明过期时才派发；计划本身、目录和部署 key 不触发。工作流必须只按标签检出并核对实际 SHA，不接收业务输入。先记录 owner、仓库、工作流、提交及上次过期 run 的唯一派发意图，丢答只核对，不自动重复 POST。pending 等待完成后再查，failed 须审查后发起新的首轮运行，unconfirmed 先核对 Actions；只有 passed 才继续生成计划。

### 可信构建与差异部署

v3 `pipeline` 仅约束正式 deploy/update；未声明保持原协议。包含 `lockDigest`、`toolchainDigest`、`argumentsDigest`（实际依赖锁、工具链、非秘密构建参数的 SHA-256 小写十六进制）、`architecture`（linux-x64、linux-arm64、win32-x64、wasm32 或 portable）和按依赖顺序排列的 `modules`（1–16）。每项恰为 `id`（`[a-z][a-z0-9-]{1,31}`，唯一）、`kind`（runtime、pages、tool、image 或 data）、`version`（1–40 位字母数字及 `._-`，字母数字开头）、`compatibility`（兼容合同摘要）、`dependsOn`（之前的模块 ID 数组，不重复）。数据库架构、格式、算法或工具链会影响的模块必须声明相应依赖和兼容合同。软件和数据可分别标版本。

运维方为控制面绑定专用私有 R2 `SBA_BUILDS`。写入方必须是独立受信发布器，先验证成功首轮 run、精确仓库、提交、工作流和构建输入，逐项核验产物来自该运行，不能把写权限给候选代码。`sdk/builds.mjs` 的 `publishBuild(bucket,identity,files)` 接受 `{repository,repositoryId,sourceSha,workflowId,workflowBlobSha,runId,pipeline}` 和按非 data 模块 ID 索引的 Uint8Array（每件 1 B–32 MiB，合计最多 128 MiB）。仅条件创建摘要对象和完整身份索引；不存生产秘密、实时数据、审计结果、数据库或现场快照。定时刷新可凭已核准发布身份调用 `loadArtifact(bucket,identity,id)`，不按 latest 读取，不把 R2 访问权传给候选。无有效索引则计划拒绝，不能降级重编。

`request.executionPlan` 包含 `buildKey`、`runId`、`artifacts`（按序的 id、sha256、size）、`skip` 及 `observationDigest`。更新可由独立业务绑定实时核对，只有版本、兼容性、静态字节及依赖均通过才跳过。data 没有缓存，只能实查同版有效业务数据或现场刷新。无绑定、首发、域名迁移均全量；绑定异常或核验漂移阻断。受信执行器在领证前经同源 OIDC 下载未跳过制品，每批最多 3 个独立模块，校验长度和摘要，仅传 `SBA_BUILD_DIR/module-<id>`。应用必须遵循计划、在写入锁内重新核对资源、串行写并验证最终状态，成功或已发布未验证回执还必须通过 `plan-applied` 和 `modules-verified`；更新仍须备份和数据保留检查。先更新固定执行器，再接入应用。

共享控制面上的业务核验器只适配部分应用时，运维方可在 `SBA_PREFLIGHT_POLICY` 的 `selected` 仓库条目中，配合单个精确 `environment` 设置 `moduleMode: "full"`。该目标的更新仍先核对预检和制品索引，再生成全量计划（`skip: []`、`observationDigest: null`），不向其他应用的核验器发送模块请求。该字段不能放在应用声明或请求中，不适用于全仓、环境列表或 `required`。省略时沿用原逻辑，核验失败不能自动切换模式。先上线兼容控制面再登记；回退旧代码前先还原策略。

#### EasyProxy 私有绑定示例

仓库 `pilots/easyproxy/` 中的 `publisher.example.jsonc` 和 `engine.example.jsonc` 分别对应两个私有 Worker，不是控制面配置替换文件。默认无公开路由，示例占位值不可用于发布。只通过运维侧 Service Binding 送入独立构建的原始 `edge.mjs`，不得将发布器、其秘密或桶绑定暴露给应用。固定目标、批准提交、工作流 blob、首轮 run、构建合同和原始字节摘要均来自运维配置。制品只包含 ECH 代码；按实例实查脚本及绑定，不从代码摘要推断 D1、Pages、动态订阅、审计或 writer 状态。这个适配器不提供 `inspect` 或 `transfer`，不能用于自动恢复。离线核验：`node --test tests/sba-easyproxy.test.mjs tests/sba-sdk.test.mjs`。

## 下一层验证

- 先测试各动作的请求、结果、退出码、超时、失败诊断和秘密不泄漏。
- 用有代表性的测试数据验证 update 的备份和保全；预升级核对源资源未变。
- 在授权的独立环境验证实际 provider 绑定、域名、凭据权限和业务登录。
- 只有实际验证过的层级才能标注通过；离线示例检查不检查网络或真实源码来源。

## 源码授权失败诊断

源码和一次性许可接口失败仍返回 HTTP 403 / `SBA_PERMIT_DENIED`。connected 和普通任务
均使用 `x-sba-denied-phase`、`x-sba-denied-reason` 的固定枚举区分请求、OIDC、任务、
GitHub run、源码传输和许可阶段；源码上游仅补充 HTTP 状态与 MIME 类别。
这些头不包含 token、claims、上游正文或异常原文，也不会绕过权限检查。
历史控制面可能未返回诊断头，缺失阶段不能作为鉴权失败原因的证据。
源码读取失败不消费部署许可；Actions 失败本身也不是应用执行回执。保留任务和锁，
不要重跑旧 run 或将其写成部署成功，恢复必须独立核实任务身份与许可状态。

## 提交没有得到预期结果怎么办？

先保存原 `taskId`，用 `state` 查任务，用 `service-state` 查实例。根据服务端返回的状态选择下一步，不要换 ID 再提交。

`409 account-lane-busy` 不等于未登记。只采信与原 `taskId` 匹配的诊断。管理站和[管理 API](management-api.md) 可按 `blockingTaskIds` 核对同一所有者的占用任务，不要靠新建任务试探或手动解锁。

| 看到的状态 | 可以做什么 | 不能据此推断什么 |
| --- | --- | --- |
| `reservation: not-attempted` | 本次请求在登记前停止。确认没有其他未决提交、占用已解除、计划仍有效后，可手动确认同一份计划 | 不是取消证明，不能排除并发请求已经登记 |
| `reservation: recorded` 或没有可核对的诊断 | 前者查已登记的原任务，后者先核对是否已登记，再查实例头及可用操作 | 不能假定无副作用、没有占锁或可以直接重发 |
| `preparation-unconfirmed` 且 `canResume` | 管理站或管理 API 可申请 `resume-plan`，核对后再 `resume-submit` | 尚未初始化不等于账号空闲，也不保证可以继续创建资源 |
| `preparation-unconfirmed` 且 `canSupersede` | 如需跳过未启动的升级，申请[替换计划](management-api.md)，核对成功基线和新提交 | 不是取消任意任务的权限。若已出现 `superseding: true`，先查实例头；仍是原任务时可重新核对替换计划，不能恢复旧版本 |
| `SBA_RUN_UNCONFIRMED` 或 `SBA_UPDATE_FENCED` | 仅符合[管理 API 的失败升级替换条件](management-api.md)时可核对原 `runId` 并申请替换 | 不能仅凭 GitHub 失败或缺失回执判断未写入；冻结后不重启旧任务 |
| `superseded` | 按 `supersededBy` 查询后续任务及回执 | 旧任务没有取得写入许可，也不证明后续任务已成功 |
| `dispatch-unknown`，没有 run ID | 对原任务调用 `reconcile`，查找唯一匹配的运行 | 没收到派发响应不等于 GitHub 没有收到请求 |
| `canRestart` | 申请 `restart-plan`，待服务端核对 GitHub 终态后再决定是否确认 | 按钮可见不证明运行已结束，更不是重跑已执行任务的许可 |
| 已发放许可或已有结果 | 核对原运行、认证回执与实际资源；符合条件时另行审阅验证或修复计划 | `unknown`、超时或 CI 失败都不能证明没有副作用 |

重新派发只适用于当前实例头、未发许可且无结果的任务。计划与提交都核对执行器、请求摘要、当前 run 的 `run_attempt=1` 以及 `failure`、`cancelled` 或 `timed_out` 终态。确认有效期两分钟，每个任务最多重新派发三次，沿用原版本、资源和占用，不允许旧 run 再领许可。

[部署 key](api.md) 仅能重新派发 `deploy` 和 `update`；管理站和 [管理 API](management-api.md) 还可处理 `preview`、`destroy-preview`、`repair`。独立 `verify` 不走此流程。具体准备条件见[生命周期](lifecycle.md)。

## 如何筛选待处理实例？

在服务页查看[异常任务汇总](management-api.md)。通道占用包括正常运行中的任务，不等于失败；恢复候选来自当前响应的操作权限，不保证可以执行。读取失败时旧回执仅供排查，不能沿用旧权限或旧占用状态。先刷新核对，再对原任务操作，不批量重派。

独立验证进行中或部署仍为 `deployed-unverified` 且独验未通过时列入待验证；验证失败也列入失败。独验成功不消除父任务的 `unknown`、失败或通道占用。已删除、已退役或被替换的旧任务不进入待处理计数。

## 部署结果和可用性验证为什么不同？

`service-state` 的 `job.status` 是原部署任务状态，`verification.status` 是独立验证任务状态。管理站在同一行分别显示两者。有任务状态不等于已收到认证回执。例如，`deployed-unverified` 和 `succeeded` 可以同时出现：版本已部署，独立可用性检查通过，但不等于完整业务验收；原部署为 `unknown` 时也不能据此确认历史数据已保全。反过来，部署成功后的验证失败不会改写部署结果。

验证处于 `dispatch-unknown` 时，管理站只核对原验证任务，不重新派发。验证结果为 `unknown` 时不当作通过。实例读取失败时，详情中的上次回执只供核对，不能沿用上次的可执行操作。

## 常见误区

| 现象 | 核查方向 |
| --- | --- |
| manifest 被拒绝 | 是否把 v3 必需的 preview/destroy-preview 漏掉，或添加了非白名单字段 |
| 表单声明被拒绝 | 是否混淆两个 schemaVersion、路径重叠、缺 template，或把秘密放入 defaults |
| 版本无法更新 | 是否应用版本未递增、使用相同 SHA，或 previous 不匹配 |
| Actions 成功但服务未知 | 检查业务 receipt 身份、status、checks，不只看 workflow conclusion |
| 资源登记或自动准备达到容量上限 | 每个 owner 最多 128 个资源名额。未就绪任务按计划中的全部资源预留，部分创建或 `unknown` 不释放名额；先核对原任务，不要换任务 ID 重试。 |
| HTTP 200 但后台不可用 | 可能只是 Access/认证页面；核实真正后台资源及登录后业务 |
| 任务 unknown | 保留证据并核对副作用；不能重新点击部署或手动清锁掩盖状态 |

不要把错误日志原文直接塞入公开 errorCode。应输出固定、安全、可归类的代码，将秘密留在受控环境中。
