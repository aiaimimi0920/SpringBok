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

## 连接部署的精确提交预检

控制面可设置 `SBA_PREFLIGHT_POLICY`（JSON 字符串）。建议正式环境采用 `required`，未登记仓库也拒绝。分批迁移用 `selected`，仅登记的仓库强制执行；完全不设置沿用原行为。空字符串、未知字段、重复仓库名（忽略大小写）或 ID 均拒绝；每份策略登记 1–100 个仓库。示例值须替换：

```json
{"mode":"required","repositories":[{"repository":"example/service","repositoryId":123,"workflowId":456,"workflowBlobSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}
```

1. 运维者审阅应用仓库 `.github/workflows/sba-preflight.yml` 及其调用的脚本、依赖和工具链。必须校验所选提交与实际检出的 HEAD 一致，按正式环境构建，关键步骤不能条件跳过或忽略失败。禁止生产凭据、写权限、OIDC、持久化检出凭据及不可信缓存。固定依赖版本。用 `git rev-parse <approved-sha>:.github/workflows/sba-preflight.yml` 取 **Git blob SHA**，不是提交 SHA；工作流变更后需重新审阅。两个数字分别是应用仓库和该工作流的 GitHub ID。
2. 在目标提交上独立执行该工作流。平台通过应用 GitHub 连接读取 Git 树与 Actions 记录（需要 Contents、Actions 读取权限），不会自动触发预检或向其传递部署秘密。平台核验的是指定工作流的运行结果，不能仅凭成功状态证明每个脚本都正确执行或仓库未自行注入秘密。
3. 新建、升级、预升级和修复候选在计划和首次提交时均检查：普通文件及固定 blob、同仓库和提交、指定工作流按 `workflow_dispatch` 和 `head_sha` 查询的首条记录、首次尝试、无关联 PR、创建不超过 24 小时且已成功。普通 CI、重跑、排队及失败不算通过，不向前寻找旧成功。计划摘要绑定 `repositoryId`、`workflowId`、`workflowBlobSha`、`sourceSha`、`runId`、`createdAt`（毫秒）。
4. HTTP 409：`preflight-policy-invalid` 为策略或登记错误，`preflight-unavailable` 为无法安全读取，`preflight-workflow-mismatch` 为身份或文件不匹配，`preflight-required` 为缺记录，`preflight-not-passed` 为未通过，`preflight-expired` 为时间无效。提交前证明变化也会使原计划失效。只读目录、已接收任务的准备恢复和独立验证、原预览清理以及旧固定策略通道不会重新选择构建证明。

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

| 看到的状态 | 可以做什么 | 不能据此推断什么 |
| --- | --- | --- |
| `preparation-unconfirmed` 且 `canResume` | 管理站或管理 API 可申请 `resume-plan`，核对后再 `resume-submit` | 尚未初始化不等于账号空闲，也不保证可以继续创建资源 |
| `dispatch-unknown`，没有 run ID | 对原任务调用 `reconcile`，查找唯一匹配的运行 | 没收到派发响应不等于 GitHub 没有收到请求 |
| `canRestart` | 申请 `restart-plan`，待服务端核对 GitHub 终态后再决定是否确认 | 按钮可见不证明运行已结束，更不是重跑已执行任务的许可 |
| 已发放许可或已有结果 | 核对原运行、认证回执与实际资源；符合条件时另行审阅验证或修复计划 | `unknown`、超时或 CI 失败都不能证明没有副作用 |

重新派发只适用于当前实例头、未发许可且无结果的任务。计划与提交都核对执行器、请求摘要、当前 run 的 `run_attempt=1` 以及 `failure`、`cancelled` 或 `timed_out` 终态。确认有效期两分钟，每个任务最多重新派发三次，沿用原版本、资源和占用，不允许旧 run 再领许可。

[部署 key](api.md) 仅能重新派发 `deploy` 和 `update`；管理站和 [管理 API](management-api.md) 还可处理 `preview`、`destroy-preview`、`repair`。独立 `verify` 不走此流程。具体准备条件见[生命周期](lifecycle.md)。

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
