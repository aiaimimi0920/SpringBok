# 请求、回执与生命周期

## RequestPath：平台输入

| 字段 | 定义 |
| --- | --- |
| schemaVersion | 与 manifest 相同，新接入为 3 |
| taskId | 本次唯一任务标识；控制台生成 dc- 加 32 位小写十六进制 |
| action | manifest 声明的动作 |
| repository | owner/repository，不是任意源码 URL |
| sourceSha | 40 位小写十六进制固定提交 |
| applicationId、applicationVersion | 与当前固定提交的 manifest 一致 |
| environment | 小写字母开头的 2–63 字符标识，可包含数字与连字符 |
| configuration | 公开配置对象；合同 JSON 字符数上限 32768，部署配置还检查 UTF-8 编码上限 |
| previous | deploy 为 null；其他动作包含 sourceSha、applicationVersion |
| context | 仅 preview、destroy-preview、repair、recover 需要；字段按动作严格限制 |
| executionPlan | 声明 pipeline 的 deploy、update 必填，其余禁止。含 buildKey、runId、artifacts、skip、observationDigest，见[构建与差异部署](validation.md) |

update、preview、repair 必须比 previous 版本更高且 SHA 不同。verify、destroy-preview 必须使用所选部署同版本同 SHA。

## ResultPath：应用输出

用 UTF-8 原子写入 ResultPath，成功写完再结束进程。stdout/stderr 不是协议，不能包含秘密。结果身份必须与请求相同。

| 字段 | 定义 |
| --- | --- |
| schemaVersion、taskId、action、sourceSha、applicationVersion | 原样匹配请求身份 |
| status | succeeded / deployed-unverified / failed / unknown |
| checks | 最多 30 个唯一 `{id, passed, durationMs?}`；id 为小写标识，passed 为布尔值，可选 `durationMs` 为 `0..3600000` 毫秒整数 |
| errorCode | 可选安全错误码，匹配 `[A-Z][A-Z0-9_]{1,79}`；不得添加原异常文本 |
| diagnostics | 可选非空对象。基础字段为 `failedStep`（小写标识）、`providerStatus`（`100..599` HTTP 状态码）、`providerCode`（`0..999999999` 整数或 `[A-Z][A-Z0-9_]{1,63}` 符号码）、`durationMs`（`0..3600000` 毫秒整数）；v3 还可按下文上报阶段和分类。禁止自由文本、堆栈、凭据或用标识符编码私有数据 |
| lifecycle | 仅预升级动作、显式修复预升级副本或其清理可用；清理恢复包括写前失败及满足下文 resumeCleanup 条件的部分清理，不是任意 UNKNOWN 重试 |

succeeded 必须至少一项检查且全部为 true。退出码 0 并不能单独证明成功；非零、缺失、身份不符或格式错误均不能接受为成功。deployed-unverified 不等于业务验收通过，verify 和 repair 不允许该状态。

failed 用于能确定失败边界的情况；有写入且结果不确定应为 unknown。unknown 不自动重放，原回执保持不可变。

### v3 执行诊断

以下是 ResultPath 的**局部字段**示例。先升级控制面和固定执行器，再让应用发送新字段；旧校验器会拒绝未知字段。未上报时间线和总耗时的 v3 应用，由新执行器在合同范围内补记入口调用耗时，不包含排队、checkout 和回执上传。没有内部阶段数据时不推算分段时间。

```json
{
  "status": "unknown",
  "errorCode": "DATABASE_WRITE_UNKNOWN",
  "diagnostics": {
    "durationMs": 900,
    "failedStep": "data-sync",
    "category": "WRITE_UNCONFIRMED",
    "effects": "POSSIBLE",
    "retryable": false,
    "recovery": "RECONCILE_REQUIRED",
    "stages": [
      {"id":"runtime-build","status":"succeeded","effects":"NONE","durationMs":500},
      {"id":"edge-publish","status":"succeeded","effects":"COMMITTED","durationMs":250},
      {"id":"data-sync","status":"unknown","effects":"POSSIBLE","durationMs":120},
      {"id":"public-verify","status":"skipped","effects":"NONE","durationMs":0}
    ]
  }
}
```

- `stages` 可选，按执行顺序列出 1–32 个串行阶段，每项只含示例中四个必填字段。`id` 唯一，匹配 `[a-z][a-z0-9-]{1,62}`。`durationMs` 为非负整数，合计不超过总耗时（未给总耗时则为 3600000 ms）。并行工作合为一个计时阶段，不重复累计。
- 阶段 `status` 为 `succeeded`、`failed`、`unknown` 或 `skipped`。跳过必须为 `NONE`、0 ms。失败或未确认只能有一个，之后只能跳过；该阶段必须和结果状态、`failedStep` 对应。成功或已部署未验证的时间线不能有异常阶段。
- 阶段 `effects` 描述外部写入：`NONE` 无写入或已确认回滚，`COMMITTED` 已写入，`POSSIBLE` 可能写入（限 unknown）。分类中的 `effects` 覆盖整个动作，按 `POSSIBLE`、`COMMITTED`、`NONE` 优先级汇总，不能只看最后一步。
- 分类可选，限 failed / unknown，必须提供顶层 `errorCode`、`diagnostics.failedStep` 及全部四项 `category`、`effects`、`retryable`、`recovery`。`category` 可为 `BUILD_FAILURE`、`DEPENDENCY_FAILURE`、`RESOURCE_BUSY`、`LOCK_UNCONFIRMED`、`PROVIDER_FAILURE`、`WRITE_ROLLED_BACK`、`WRITE_UNCONFIRMED`（必须为 POSSIBLE）、`VERIFICATION_FAILURE`、`EXECUTION_UNCONFIRMED`。
- `recovery` 为 `NEW_BUILD_REQUIRED`、`RECONCILE_REQUIRED`、`MANUAL_REVIEW` 或 `RETRY_AFTER_REVIEW`。unknown 仅允许核对或人工审查。布尔 `retryable` 仅在 `RETRY_AFTER_REVIEW` 时为 true，且必须是 failed + NONE。所有建议都不是执行许可。

控制面保留认证回执中的 `job.result.diagnostics`，服务详情展示执行、验证和历史诊断。回执证明报告来源，不证明业务资源状态。执行器超时、结果非法或退出码冲突时按可能写入处理，不采信缺损阶段；Runner 丢失且没有回执时不能据此恢复进度。这里的时间线不是实时检查点，不触发解锁、重试或续跑。

连接部署若仅因 `SBA_TASK_DEADLINE` 被控制面标为 unknown，且已领取执行许可但尚无应用
结果，核对时仍可读取原 run 的结果产物。必须通过原 run/attempt、固定 executor、任务与
请求摘要、permit、artifact 摘要及应用结果合同的全部认证；运行中的任务或仅有 GitHub
Success 均不足以恢复。平台追加持久 `receiptRecovery` 观察，保留原超时状态不改写，
不重新派发或发放许可；当前服务按认证的原执行结果投影。只有成功结果才按普通完成流程
释放原 lane 并开放后续升级，真实应用 unknown/failed 不会被覆盖。API 返回
`receiptRecovery.original` 和 `observedAt` 供核对历史；这不是独立健康 verify 晋级 UNKNOWN。

对已取得应用 `unknown` 回执的同实例 Workers 更新，owner 可通过管理站或 [管理 API](management-api.md) 在独立可用性验证通过后
选择“核对现场版本”。平台核对指定账号、原 Worker 的全量活跃部署、部署时间窗口和原 D1/KV
绑定，确认后在原任务旁追加 `observation`，保留关联目标、核对时刻和 Worker 版本 ID。
目标 SHA 来自原请求，不是 Cloudflare 对活跃制品源码的证明。登记为一次观察，不是实时状态、
历史数据保全或应用成功回执；不重发任何执行任务、不释放原占用、不开放下一次更新。

### v3 应用 SDK（Node 22）

固定执行器为 `.mjs` 入口提供 `SBA_SDK`（本地模块 URL）与 `SBA_INPUT_DIGEST`（私有请求文件摘要）。无需下载 npm 包。使用 SDK 的应用必须先切换到配套执行器；未采用 SDK 的入口仍可直接读写协议文件。以下为 `deploy` 适配器片段，业务模块由应用实现，必须实查而非固定返回成功：

```js
import { inspectVersions, publish, checkService } from './business.mjs';
const { runApplication } = await import(process.env.SBA_SDK);
await runApplication({
  deploy: {
    steps: [{ id: 'publish', probe: inspectVersions, run: publish }],
    verify: async ctx => ({ checks: [{ id: 'service-ready', passed: await checkService(ctx) }] })
  }
});
```

- 为每个动作实现同名对象，`recover` 改用 `recovery[mode]`。SDK 核对输入、控制时间预算、记录阶段并原子输出结果。`ctx` 提供 `request`、`signal`、`remainingMs()`、`secret(name)`；秘密限动作白名单，修复仅开放所选描述的子集。应转发取消信号，并给结果留出时间。SDK 不提供 OIDC 或部署许可。
- 可选 `writeFailureCodes` 是动作适配器预先声明的固定分类数组（最多 64 个，`[A-Z][A-Z0-9_]{1,63}`）。在写步骤 `run` 或模块 `publish` 中可用 `ctx.unconfirmed(code)` 抛出未确认错误。只有 `unknown` 检查点也收到确认且未超时才附带白名单 `diagnostics.providerCode`；主码仍为 `SDK_WRITE_UNCONFIRMED`，不能据此放锁或重试。不要传异常正文或动态拼接外部响应。旧执行器无此方法时直接抛出固定错误。
- `steps` 最多 28 个，标识不重复且不以 `sdk-` 开头。纯读用 `readOnly: true`；写步骤必须用只读 `probe(ctx)` 在写前、写后实测同一组有序资源，返回下节 `resources` 数组。`verify` 动作禁止写。写入前必须收到持久确认；写入抛错、完成确认丢失或超时不会自动重试。步骤另有 `ctx.operationId`，按仓库、任务、提交和步骤派生，retry/resume 使用父任务标识；业务必须自行实现幂等与条件写。
- `verify(ctx)` 必须返回真实 `{checks, lifecycle?}`，遵循各动作的成功合同。缺失适配器、空检查或检查未通过不能结算成功。离线单测可直接导入 `sdk/application.mjs` 的 `executeApplication({manifest,request,environment,checkpoint,adapter})`，其中 `checkpoint(event,signal)` 只能在确认已持久化后 resolve，失败须抛错；测试替身不等于平台验收。
- 有 `executionPlan` 时，不使用普通 `steps`。可选 `prepare({module,artifact,prior,signal,request})` 仅纯读，按依赖最多三路，`prior` 为此前批次的结果 Map，`artifact` 是同一文件描述符限量读取并验摘要的 Buffer（data 为 null）。`validatePlan(ctx)` 须重新核对现场并返回 true；随后串行执行 `before` 步骤、未跳过模块的 `probe(ctx,module)` 与 `publish(ctx,module,prepared)`、`after` 步骤及验证。省略 prepare 时传该 Buffer 或 null，不要按路径重读。写入仍须在业务锁内校验前置条件。
- 恢复先调用 `reconcile(ctx)`，其 `{writer,versions}` 必须是实查的新任务持锁人和与计划完全一致的有序资源版本。retry/resume 的步骤必须匹配已完成前缀和断点；SDK 跳过前缀。recover/rollback 要单独实现补偿或回退，不会自动倒放步骤。

### 计时与跨项目统计

v3 固定执行器在回执 `diagnostics.runner` 写入 `checkoutMs` 和 `artifactsMs`（0–3600000 毫秒整数，无制品目录时后者为 null），不与应用 `durationMs` 混算。管理站按需读取[管理 API](management-api.md)的 performance；`scanned/available` 是本次扫描量与索引总量，`unavailable` 是读取出错数，`included` 只计有任务状态的正式 deploy、update、repair、recover，不含预览或独立验证。按仓库与应用分组，缺样本不补零。

- `measured`、`p50`、`p95`：有计时的部署与更新，从提交至控制面首次收存认证回执，含失败；迟到回执用核对时间。百分位取向上取整的有序样本。`stages` 按实际非跳过阶段及 Runner 分项给出次数与平均毫秒。
- `firstSuccess/first`：已结算或未确认的 deploy 中，未重启且成功的比例。`hits/lookups`：原 run 各模块首次获准读取时，制品身份及内容校验通过数与实际请求数，不计计划跳过。`retries` 仅计已领证的 retry。
- `recovered`、`recoveryMs` 是成功且有计时的 repair/recover 次数及平均任务耗时，不是完整事故恢复时间。`lastFailure` 是窗口内最近失败或未确认任务的安全错误码、分类或状态。统计不改变任务状态、触发核对或授权写入。

### v3 连接部署：可选的持久检查点

最终回执只能在入口返回后生成。若要在 Runner 中断时保留进度，应用可在关键操作前后分别报告。仅连接部署的 v3 非 `verify` 任务支持，要求控制面和固定执行器均已升级。以入口环境中是否存在 `SBA_CHECKPOINT_DIR` 检测能力；旧应用无需写入任何文件。若业务要求写前必留证据，缺能力时必须在写入前停止，不能静默降级。

1. 在该目录内先写临时普通文件，再原子重命名为 `checkpoint-1.json`（UTF-8 无 BOM，最多 1536 字节）。序号从 1 连续递增，文件名不补零。保留所有事件和确认文件直到退出，不放其他文件，不要用链接、复用文件、并行上报或自行创建确认文件。
2. **等待同目录的 `checkpoint-1.ack` 出现后才能开始这次写入**。写入完成并核实后提交 `checkpoint-2.json`，等待 `checkpoint-2.ack` 后再进入下一阶段。所有等待须设上限并计入入口预算。收不到确认时停止，不重放写入；无法确认副作用就返回 `unknown`。
3. 每个阶段一对事件，最多 32 对。示例中摘要仅是占位值，实际使用应用核实的写前、写后公开版本标识的 SHA-256（小写十六进制）。不得使用秘密、原始 ETag、业务数据或日志作为公开字段。

```json
{"sequence":1,"id":"database-migration","status":"started","effects":"POSSIBLE","resources":[{"key":"resource-database","versionDigest":"1111111111111111111111111111111111111111111111111111111111111111"}]}
```

```json
{"sequence":2,"id":"database-migration","status":"succeeded","effects":"COMMITTED","resources":[{"key":"resource-database","versionDigest":"2222222222222222222222222222222222222222222222222222222222222222"}]}
```

- `id` 为 2–63 位小写字母、数字或连字符，字母开头，阶段间不重复。`started` 仅允许 `NONE`（只读）或 `POSSIBLE`（计划写入）。结束事件同 ID、同资源键及顺序，`succeeded` 或 `failed` 可报告 `NONE` 或 `COMMITTED`；写入不确定用 `unknown` 和 `POSSIBLE`，部分明确提交可报告 `COMMITTED`。只读阶段始终 `NONE`；失败或未确认后不再追加新阶段。
- `resources` 为 0–8 个不重复资源，可能或已写入时至少一个。`resource-` 接部署资源声明的 key，`target-` 接该计划解析后的有效目标序号（从 0 开始）。控制面核对计划归属，不替应用计算或担保现场版本。
- 执行器自行调用同源 `/sba/v2/checkpoint`，不向应用传递 OIDC、许可或上报地址。只接收原执行中任务的匹配许可、请求摘要与原 run；同序号同内容幂等，冲突、乱序和终态追加均拒绝。仅在持久化后写 `.ack`。上报异常或有未闭合阶段时，执行器不能把应用的正向结果当作成功，返回 `unknown / SBA_CHECKPOINT_UNCONFIRMED`。
- `state`、`reconcile` 和 `service-state` 的 `checkpoints.binding` 绑定任务、实例、动作、提交、计划、资源清单摘要、请求摘要、执行器和 run；`events` 保存 `event` 与服务端 `recordedAt`（毫秒）。无记录时不返回该字段。检查点只是认证来源的应用观察，缺少完成事件不等于没有写入。它不结算任务、释放占用或授权重试，`resume-plan` 仍只处理执行前的准备恢复。

### 阶段恢复

可选 v3 `actions.recover` 与其他动作一样声明 `timeoutSeconds`。需同时启用 `ENABLE_SERVICE_RECOVERY=yes`、绑定私有 `SBA_ENGINE`、升级固定执行器。仅适用于非预览、非域名迁移的连接部署、更新及其恢复。原任务必须已经领证且为 failed 或 unknown，原应用回执或持久检查点至少一项可核对。`reconcile` 先找原认证回执；`inspect` 另行只读查询精确首轮 run 和业务资源，不以健康检查代替版本实查。原 run 未结束、其他写入者、业务仍活跃、资源缺失或冲突时不得接手。

管理站「恢复核对」或[管理 API](management-api.md)仅允许选择返回的 `modes`。`retry` 要求已明确失败、应用允许、无副作用且现场未变；`resume` 要求已完成前缀和确认无写入的失败断点、版本一致；`recover` 要求检查点及已核实的部分或完整写入，只执行补偿或收尾，不重复已提交步骤。`rollback` 仅允许更新的上一个已成功且应用核验兼容的固定版本，同配置、资源、凭据映射和连接；该版本也必须声明恢复动作。新代码修复仍使用更高版本 `repair`。

应用收到 `action:recover` 和 `context`：`mode,instanceId,parentTaskId,parentRunId,requestDigest,resultDigest,journalDigest,inventoryDigest,evidenceDigest,lockDigest,stage,completed,versions`。`versions` 按资源、目标顺序含 `key,versionDigest`。`previous` 指异常任务版本。只有重新核对写入者为本任务、现场版本一致、数据保全、服务就绪并条件释放自己的锁后才可成功，回执须有 `lock-owner-verified,resource-versions-verified,data-preserved,service-ready,lock-released` 和对应的 `retry-completed`、`resume-completed`、`recover-completed` 或 `rollback-completed`。不接受 deployed-unverified。

执行器每 30 秒向同源 `/sba/v2/heartbeat` 用原 OIDC 和许可报告存活；两分钟无消息仅为 `STALE_SUSPECTED`。`engine.state` 是平台任务状态（不证明外部锁空闲），`engine.history` 记录交接意图和确认。交接结果不明时不重发，不交付凭据，不根据时间释放占用。原任务保持原结果；无回执的异常任务在确定接续后封存，不再由迟到回执改变其占用归属。

## 动作责任

同一 owner 在同一云账号可同时执行最多 4 个独立的单账号 v2 Workers 任务。每项仍须独立审阅、确认并按自己的 `taskId` 查询；这是并行执行，不是批量授权或自动排队。仓库与环境的组合、Worker、域名及资源不能与其他实例冲突。一个任务成功只释放自己的执行名额，资源归属不随之释放；未知结果继续占用原名额。
旧版独占任务、跨 owner、邮件路由、套件、多账号任务与服务删除不和其他任务并行。修复承接原任务的名额，不另起一次部署。

普通连接部署提交时，在重新核验计划后、登记实例头前，只读检查全部涉及的账号和 GitHub 仓库通道。已知冲突不会让本次请求登记任务、占用第一条通道或创建资源。计划仍可审阅，生成计划不会保留名额。接管父名额的修复和阶段恢复、替换未启动升级各按原专用检查执行。
检查和领取不是跨对象事务：登记后仍逐个原子领取，若此时被抢占，保留原记录和可能已领取的名额，不自动撤销或重派。恢复确认同样要复查，检查已忙时不消费恢复权，但检查通过不保证之后必能领到名额。

平台准备阶段与应用执行结果不同。对于单账号 v2 首次部署（持久阶段仍是 reserved、资源创建记录为空）以及单账号同实例 `update`（任务已登记但因同账号通道忙等前置拒绝尚未初始化 `ConnectedDeployment` 且未占用账号锁），若任务尚未初始化且未领取过恢复权，服务页可提供“继续部署”。
确认前会先只读核验该任务可用的执行名额且原任务未曾占锁；确认绑定原任务、原计划摘要、当前身份和两分钟有效期，同实例更新会从可信父任务与固定源码提交重建计划并强制比对 SHA-256 摘要，不改应用 SHA、配置、资源或执行器。
一次性恢复权先原子持久化（`resuming` / `recovery`），原始在途提交不能借用它创建资源；创建后的失败仍保留
unknown，不允许再次恢复或新建任务绕过。已有 bootstrap、creating/ready/unknown、
多账号、预升级、修复及需要管理员初始化秘密的准备任务不在此恢复范围内。
这不是新的 SBA action，不重放已经执行的应用，不删除原记录或解锁其他任务。

**替换未启动的升级**：管理站和[管理 API](management-api.md) 可用 `supersede` 直接选择高于待升级版本和已部署版本的新提交。仅支持单账号 v2 同实例更新，要求上一个有效任务有 `succeeded` 回执、当前任务未初始化、从未占用账号名额且未开始恢复。域名迁移、待轮换的业务秘密、首次部署、预览、已派发和结果不明的任务不能按此路径跳过。计划从成功版本继承配置、目标、资源和业务秘密，按当前策略重新检查最终提交；不要求重新构建中间版本。执行器只收到一次普通 `update`，其 `previous` 指向成功版本。应用仍须能从该版本完成全部必要的数据迁移。

派发响应丢失时，`reconcile` 按唯一 `sba:<taskId>:<requestDigest>` 标题、执行器 SHA 和 `run_attempt=1` 查找原运行，排除已归档的尝试。补记 `runId` 不会重开过期许可。只有取得未执行证明并通过单独确认，才可重新派发；各类操作的条件见[排错指南](validation.md)。

| 动作 | 应用必须承担的行为 |
| --- | --- |
| deploy | 使用确认的配置与资源进行首次部署，验证真实可用性 |
| update | 保留同实例业务数据；succeeded 或 deployed-unverified 必须含 backup-created、data-preserved 两项通过检查 |
| verify | 只验证选定的已部署版本，不借机发布或初始化 |
| preview | 从源数据副本在独立资源演练候选版本，验证迁移并隔离外部副作用 |
| destroy-preview | 只清理批准的预升级资源，不修改源服务 |
| repair | 可选；基于明确父证据实施声明的修复，不重放原任务、不篡改历史 |

## 预升级 context 与 lifecycle

preview context 恰好包含 source、resources、urls。source 包含 instanceId、taskId、sourceSha、applicationVersion、environment、configuration、resources、resultDigest。源 environment 必须不同；新资源不能与源资源身份重叠。含 domain 资源时 urls 为 1–8 个唯一 HTTPS origin 且须匹配域名资源；仅含 worker/pages 目标而未声明 domain 时 urls 为空数组。完整预升级请求编码不超过 48 KiB。

destroy-preview context 恰好包含 instanceId、previewTaskId、resultDigest、resources，不含 urls。资源清单 1–20 项，每项包含 key、kind、accountId、remoteId、name；kind 可为 d1、kv、worker、r2、domain、pages、github-actions。完整清理请求同样不超过 48 KiB。

仅 preview 的 source.resources 还可包含只读 email-routing 身份，其 remoteId 为
`email-routing:<32位zoneId>`、accountId 为 Cloudflare 账号。可写 context.resources 和
destroy-preview 清单均不允许此 kind。rehearse 生成配置时强制将声明的邮件 JSON 字段
置 null，不复制正式根域 catch-all。执行端仍由应用验证邮件副作用隔离；平台不是凭据沙箱。

preview lifecycle 包含 resources、urls、snapshot；resources 各项为 key/status，状态为 created、absent、unknown。snapshot 为 null 或 `{id, createdAt}`，id 是 64 位十六进制摘要，createdAt 是正的安全整数时间值。

preview 成功要求所有资源 created、所有批准 urls、非空 snapshot，并通过 snapshot-copied、migration-verified、source-unchanged、side-effects-isolated 四项检查。destroy-preview lifecycle 仅含 resources，状态可为 removed、absent、failed、unknown；成功必须全部 removed/absent 且 status 为 succeeded。失败可无 lifecycle；只要提供就仍需满足结构与清单匹配。

## 修复 context

repair context 恰好包含 repairId、parentTaskId、parentRunId、requestDigest、resultDigest、errorCode。父任务必须不同，GitHub run 为正整数，两项摘要均为 64 位小写十六进制；操作与错误码必须匹配 manifest.repairs。执行器写完本地回执后通过新鲜 OIDC 令牌向 `/sba/v2/receipt` 发起最佳努力主动上报，并由控制面 DO 定时 `alarm` 后台自动收尾（GitHub Artifact 保留 30 天作兜底）；若父任务回执早已在控制面验签持久化但后续 GitHub Artifact 已过期或返回完整空清单，平台在核验原 GitHub Run 身份与已完成状态后仍允许基于持久父回执发起修复。仍存在但身份、摘要或内容不合法的制品不允许走此兜底。

修复 preview 或其失败 repair 时，context 额外且必须包含 `preview`，其值为平台从已验证父回执及原计划
继承的完整 preview context（source、resources、urls）；客户端不能提供或替换。所选修复模板
必须显式允许父 action=preview。源 SHA 必须与失败副本和新修复提交都不同；应用版本继续递增，
runtime、原资源、配置、连接与秘密来源均保持。新任务原子接管原执行 lane，原 UNKNOWN/failed
及其 run、request、result 摘要仍保留；在途、陈旧 head、无认证回执或重复派发继续拒绝。

新控制面另附 `previewBaseline: {sourceSha, applicationVersion, instanceId}`，指向原副本候选和实例，而非最近失败
repair 的版本。它由认证父请求继承；兼容首个旧 repair 无该字段时，从其 previous 取得原
副本版本及原 parentTaskId。后续修复必须显式允许父动作 repair；账号 lane 认领再次校验原 preview 与 baseline，
不能在请求中替换、重新取源快照或跳过父 UNKNOWN。原副本版本须高于源版本，且不高于父版本；
SHA 不得为源或新候选，instanceId 必须为原副本，不能为源或新任务。旧首个 repair 请求可不含 baseline，普通实例 repair 不允许该字段。

普通 repair 及副本 repair 成功必须通过 repair-completed、data-preserved、unchanged-resources-verified、service-ready。service-ready 证明应用声明的配置就绪范围，不自动证明用户已完成 Access、邮箱验证或后台登录。

修复预升级副本还必须提供完整 preview lifecycle，并通过其四项检查。成功后仍使用原副本
instanceId，新 repair task 成为 head；后续 destroy-preview 的 previewTaskId/resultDigest 绑定
新 repair 回执，资源仍是原副本清单，不获得源实例写权限。应用持久 provenance 也必须绑定
原 instance 与新任务，不能把普通 repair 成功或旧 UNKNOWN 当作清理授权。该合同需新控制面与
固定 executor 一起发布；真实修复与永久删除分别验收，不以本地测试替代。

写前失败的测试清理采用独立判别分支：repair context 只额外包含
`cleanup: {sourceSha, applicationVersion, context}`。其中 context 是原 destroy-preview 的
完整 context，SHA/version 是原清理绑定的已部署版本；后续清理 repair 逐代继承它，不能
改成最近失败 repair 的候选版本。该分支不得同时含 preview/previewBaseline。外层仍是
更高版本的固定修复代码，但不意味着发布该版本的 Worker。

默认仅 preview 实例、认证父结果为 failed 且未提供 lifecycle 时，平台才允许此种恢复，并需
候选模板显式允许 destroy-preview 及实际父动作、准确错误码。无 lifecycle 不是零写入
证明，应用仍必须认证原持久 provenance、原完整资源/状态、未消费的一次性 authority
及未被共享等前置；该默认路径不能再次使用已消费权限。平台在计划与账号 lane
接管时均重核父证据，保留旧 failed，不解锁或重放原任务。客户端不能替换 cleanup。

清理 repair 成功必须通过 repair-completed，提供与原清单完全匹配且全部 removed/absent
的 destroy-preview lifecycle；不要求虚假的 data-preserved/service-ready。控制面将实例标为
deleted，不返回测试地址、不把清理代码当已部署版本。未声明下述能力的模板仍不能恢复 unknown/部分删除。
本合同需要兼容控制面及固定 executor 发布，源码测试不等于真实永久删除验收。

### 显式部分清理恢复

仅 `resumeCleanup: true` 的清理模板可承接有完整 artifact 认证的 completed failed/unknown
父执行。首次父回执须含 passed 的 `preview-authority-verified`、`preview-ingress-stopped`
及合法的完整清单 lifecycle；后续父必须已持有该恢复上下文。准确父动作、错误码、递增
固定应用版本、原连接/秘密/资源及原 lane 规则不变，不重跑旧任务、清锁或改写旧回执。

平台派生只读 `context.cleanupProgress`，恰好含 `consumedTaskId`（原消费任务）、`permitAt`
（该任务原许可时间，毫秒）、`journalTaskId`（已认证的持久 claim anchor 或 null）和
`parentResult`（完整认证父结果）；`context.cleanup` 始终是原清理基线，不随修复版本替换。
有 passed `cleanup-resume-claim-persisted` 时 anchor 更新为该父任务，否则继承已有 anchor。
应用必须检查父摘要，并在 INSERT 回执丢失时优先读取精确父 task 的签名行，不把缺少
passed check 解释成无写入。平台的上下文是执行证据，不代替应用持久防重复机制。

应用须在删除前持久化并独立读回绑定本任务、认证父链、原消费身份及完整 witness 的
唯一 claim。仅删除仍在且身份相等的获批目标；缺失项只读确认。日志不可被提前删除；
只有日志所在资源最后一项未确认、父回执其他项均完成、全部清单及入口独立不存在时，
可仅以只读核验收尾。其他日志丢失、签名不符、目标重建/新增内容或共享引用均停止，
不重新采样证据、不建替代资源。具体日志存储及业务删除仍由应用实现，不由平台接管。

业务秘密的 repair 授权沿用原实例 profile，并与 repair 声明的 secretNames 取受限范围；
不允许通过 repair 输入替换 profile、扩大名称或读取管理员 bootstrap 密码。未选名称在
执行许可中为 repair-not-applicable；选中名称接受任务时建立独立加密快照。此能力发布
状态与具体版本边界见 [云套件](cloud-suite.md)。应用仍负责根据父证据和实际资源判断可
修复边界，不得把取得凭据或平台继续持有的 lane 当作原云操作可以重放的证明。

普通实例 head 的终态 repair 可以创建一次独立 verify，与 deploy/update 使用相同的
固定 SHA/version/config 和一次性 reservation。verify 请求不继承 repair context，全部
秘密为 verification-not-applicable；在途任务、陈旧 head、preview 和 verify 自身不适用。
验证成功不改写 repair 或原部署回执，不提升 UNKNOWN，也不释放其未知资源锁。此能力
已随 SUITE-06 发布控制面；平台上线和源码回归通过不是应用修复或线上验证回执。

创建新的独立 verification child 时，使用当前受信的执行器 pin 与 runner origin，并保留
父应用固定 SHA、版本与配置；配置无效时不消费唯一验证 reservation。已有 child 继续
读取其持久执行器身份和一次性许可，不因之后的 pin 轮换重建或重派发。

平台普通服务删除不是 manifest 中的第七个 destroy 动作；不要自行发明接口。删除流程核对平台持有的资源身份并由用户明确确认。R2 删除、邮件引用检查、catch-all 先解绑及普通 delete-unknown 的只读核对收尾支持与限制见 [部署声明](deployment.md)；核对仅在原清单全部不存在后释放原 claim，不赋予重新删除权限。本地测试通过不代表控制面已发布或真实实例已清理。

事实来源：[contract.mjs](https://github.com/aiaimimi0920/SpringBok/blob/main/src/sba/contract.mjs)、[preview.mjs](https://github.com/aiaimimi0920/SpringBok/blob/main/src/sba/preview.mjs)、[repair.mjs](https://github.com/aiaimimi0920/SpringBok/blob/main/src/sba/repair.mjs)。

### EasyProxy 的终态确认

仅对已部署且配置了独立私有绑定的实例适用。`recover` 仅确认原更新已提交的终态，不从中间写步骤重放。原运行必须结束，业务锁空闲，原任务的部署证明、审计清理、发布清单与 ETag、Worker 和批准资源一致；资源版本按整套提交证明与各资源身份计算。确认权只能条件创建一次，应用还要核实部署签名、不可变对象和 MiSub 实况。缺失证明、未知写、过期预检、并发变化或未关闭的确认权都不能视为成功；禁止人工跳过检查或清除业务锁。
