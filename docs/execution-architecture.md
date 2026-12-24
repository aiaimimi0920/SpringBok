# 当前执行架构与隔离边界

当前范围以[总计划](development-plan.md)为准。本页替代早期“每台服务器安装
Core/Mongo/Periphery 作为首条产品链”的设计，不再将该方案作为 SBA 部署前置或安装承诺。

## SBA 主链

```text
管理页 → Access → /api/admin                 ┐
部署脚本 → 部署 key → /api/v1               ├→ Worker 按身份与路由授权，校验写入来源和 CSRF
管理脚本 → 管理 key → /api/v1/admin         ┘
  → ConnectionVault：连接、资源、秘密与不可变计划
  → DeploymentLocks + ConnectedDeployment：资源占用、任务和一次性许可
  → 固定 GitHub Actions executor → 应用 SBA → 可选阶段检查点 + 认证回执
```

各入口的权限和有效期见[管理鉴权](private-cloud-management.md)。路由入口为 `cloud/worker.mjs`，部署操作由 `cloud/deployment-api.mjs` 分发，connected 派发入口为
`cloud/connected-api.mjs`。平台不运行应用迁移，不推断数据库结构；应用执行合同见
[共享生命周期](../ai-docs/lifecycle.md)，控制面操作见[服务生命周期](service-lifecycle.md)。

执行器固定来源、可信传输和身份前置见 [runner](sba-runner.md)、
[GitHub 传输](sba-github.md)、[控制链配置](sba-cloud-control.md)。应用固定 SHA 必须可信且
经过审阅；环境过滤不是恶意代码沙箱。GitHub run 成功不等于业务成功；unknown 不自动重放。

连接部署的候选可按 `SBA_PREFLIGHT_POLICY` 强制精确提交预检，见[验证说明](../ai-docs/validation.md)。

制品只经私有 R2 读取，`SBA_ENGINE` 的 `/modules` 复用下述 nonce/binding 信封。输入为 `instanceId,previousTaskId,previousResultDigest,repository,sourceSha,environment,configurationDigest,buildKey,modules,artifacts`。独立按实例清单实查，按声明顺序返回数组，无法证明的行用 null；其余为 `{id,version,compatibility,sha256,verified}`（data 的 sha256 必须是 null，verified 要覆盖业务数据有效性）。不可直接回显候选值。确认和领证重算，变动拒绝，不覆盖旧计划。`ENABLE_SBA_PREFLIGHT_DISPATCH` 独立控制管理入口，不赋予部署 key 或受限自动化触发权限。
`cloud/deployment-checkpoints.mjs` 在原任务的 SQLite DO 中独立保存最多 64 个事件，
`src/sba/checkpoint-mailbox.mjs` 负责本地确认。回退到旧控制面时旧任务结构仍可读，
但不再接收新检查点；不能在有依赖写前确认的在途任务时切换。先部署兼容控制面，
再按授权更新固定执行器，最后由应用选择接入。现场版本摘要是应用报告，不是供应商证明。

`ENABLE_SERVICE_RECOVERY=yes` 另需由运营方绑定私有 Service Binding `SBA_ENGINE`。它是独立信任根；不得发布公网路由或交给部署候选实现。`cloud/service-recovery.mjs` 在检查、计划、确认和领取时实查，`cloud/engine-adapter.mjs` 固定 POST `/inspect` 和 `/transfer`。请求 `{nonce,binding,input}`，binding 为规范化 input 摘要，响应 `{nonce,binding,output}`，最多 16 KiB。`inspect` 按实例白名单核对资源归属、全部业务版本、后台子进程停止和回退兼容性，返回 `{writer,lockDigest,quiescent,versions,disposition,rollbackSha}`，disposition 为 unchanged/partial/committed/conflict。版本与检查点使用同一公开摘要语义。首次部署的实例 ID 是原任务 ID。

`transfer` 只能按原版本条件接管，使用 `sdk/r2-writer.mjs` 适配专用 R2 协调对象；保持其他字段，所有业务写入者必须遵守同一代际围栏。应用须在任何操作前再查归属和版本。SQLite DO 事务内交接原占用；记录许可、写前意图后才尝试外部 CAS，丢答不重发。多个账号和外部写入并非同一事务，任何未确认都须人工核对，不要以重试代替。禁止对生产历史锁直接套用此适配器。
产物复用、差异部署和并行须另有可信构建身份、依赖与资源隔离证据，不从阶段成功直接推导。

## 独立保留的路线

- `SbaDeployment` 保存固定 policy 的既有任务；不随连接配置自动迁移或清空。
- `OwnerCatalog`、`NodeMailbox` 支持目录、加入、角色控制和心跳；`NodeTelemetry`
  支持独立观测授权和有限 latest 指标。见[加入](node-enrollment.md)、
  [凭据](node-credentials.md)、[通道](node-channel.md)、[指标](node-telemetry.md)。
- `TargetMailbox`、旧 Node 出站桥与 Komodo fixture 仍是固定联调，不是任意远程执行器。
  不放宽旧协议以冒充真实业务接入，不重命名 fixture 身份，不改写历史 JSON 证据。

节点 `execute` 与 `observe` 身份隔离；观测不持有部署凭据，不用容器自己的指标冒充宿主。
Linux 采集受当前 namespace 限制，详见各指标说明。节点本身是受托证据来源，不能承诺抵抗
恶意节点伪造。只读诊断不解除任务阻断，网络恢复只恢复核对，不自动重做未知写操作。

## 持久化与权限

八个 SQLite DO 的职责和兼容边界见[存储架构](storage-architecture.md)及总计划。
Worker 临时文件不作为持久任务真相；跨 DO 或网络写入不是同一 SQLite 事务。
先持久化意图再发外部写，回退不删除新记录、不将旧 claimed/unknown 任务重新排队。

历史集成的 Docker socket 是对应 daemon 的管理权限，容器名或 label 不构成隔离。
Komodo 的生产接入、依赖容量、来源和许可须独立评估，本仓库不捆绑其实现；不因本页授权
安装、开放端口、创建凭据或运行特权测试。真实服务器业务部署和恢复演练的未验边界见总计划。
