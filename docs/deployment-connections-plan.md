# 部署连接、资源与运行边界

本页保留当前控制面配置与恢复约束；DC-01–DC-05 的历史规划和发布过程通过 Git/PR
追溯。应用声明以 [共享部署参考](../ai-docs/deployment.md) 为准，不在此维护旧版字段表。

## 使用与权限

SpringBok 聚焦部署：添加连接 → 选择应用固定版本 → 配置目标和资源 → 审阅确认 →
受控执行器运行应用 SBA → 查看认证回执。监控面板不是部署前置，应用迁移由应用负责。

- GitHub/Cloudflare 连接属于当前 owner；只读验证成功不代表部署写权限已验证。
- 连接容量、字段和 CAS 以 `cloud/connections-store.mjs` 为准。连接支持同 ID、同目标的原地凭据轮换（`rotate`）：新凭据只读校验失败返回 422 且保留原有效密文与 revision；校验通过后递增 revision，并同步更新同 `@owner` GitHub 账户连接下未停用的派生仓库连接。连接 revision 变化使绑定旧版本的未提交 2 分钟预览计划失效；已部署存量实例的删除、删除核对、预升级测试、清理与修复读取原连接 ID 的当前已验证版本并在新计划中重新绑定当前 revision；重新验证失败不继续展示旧成功状态。
- 父凭据轮换的最终事务同时核对全部未停用派生连接的集合及 revision。并发创建、停用或重验改变集合/版本时整次轮换返回 409，父子不做部分更新；重新读取状态后才能明确发起新的轮换。
- 停用连接仅改变平台可用状态，不撤销供应商 token、不删除远端资源，也不是撤回已批准任务。
- 浏览器不持久化凭据，输入提交后清空；API/日志不得回显明文、密文或 token 片段。
- 资源登记、只读发现与实际资源创建是不同操作。Worker 是运行目标，D1/KV/R2 是应用
  资源；混合套件、创建/绑定和生命周期条件见共享参考，不能套用首版“仅已有资源”限制。
- [部署 key](../ai-docs/api.md) 使用固定 owner 的已有连接和秘密引用。它不能管理连接或登记资源，但确认 v2 首次部署仍可能创建云资源，不能当作只读凭据。
- [管理 API](../ai-docs/management-api.md) 使用独立的永久或限时管理授权，支持与管理站一致的连接、资源、秘密和生命周期操作。

## 连接保险库

SSH 推送使用同一 owner 保险库、独立 `ssh_hosts` 与 `ssh_tasks` 表和 alarm，不占用 Cloudflare 账号/节点身份。连接信封绑定主机、端口、用户、指纹和不可变连接 ID；排队的初始化材料绑定整个计划，开始准备或取消时移除。运行期间不允许修改对应连接。密钥环轮换时需一并重验 SSH 连接，并等候旧排队材料处理完毕。详见 [VPS 与 Compose](../ai-docs/vps.md)。

`ENABLE_CONNECTIONS=yes`、绑定及合法 `CONNECTIONS_ENCRYPTION_KEY` 是启用前提。
该 secret 支持单把 32 字节随机密钥的 64 位十六进制表示（v1 信封），或最多 8 把不同密钥的 JSON 密钥环 `{"active":"k2","keys":{"k1":"<64hex>","k2":"<64hex>"}}`（v2 信封，保存在服务端）；
`cloud/connections-crypto.mjs` 使用 AES-GCM、随机 IV，以及绑定密钥标识（v2）与 owner/连接/provider/target 的 AAD。数据库保存密文和公开元数据，不把 key 或凭据写入仓库、页面导出和日志。

轮换保险库密钥时须在密钥环 `keys` 中保留旧密钥以继续读取既有 v1/v2 密文，将新密钥设为 `active` 后通过连接重验（`verify`）或凭据更新（`rotate`）渐进重封。移除仍被密文引用的旧密钥会导致对应记录解密失败关闭，不能通过清库、重建连接或静默覆盖密文伪装恢复。

## 发布、兼容与恢复

- 固定 policy 的旧任务链与 connected 链独立存在；新连接设置不自动迁移旧任务、
  NAccount 配置或环境密钥，不覆盖历史 policy、执行器 pins 和一次性许可。
- 发布须读取实际线上配置并保留 vars、secret bindings、DO namespaces、迁移、域名、
  调度及固定执行器身份。不要把仓库默认模板整体覆盖线上动态配置。
- 回退须先检查代码与持久 schema 兼容，必要时关闭功能入口；保留数据、任务和 UNKNOWN，
  不删除 DO/迁移或重放任务来解锁。配置备份不等于业务数据备份或完整恢复演练。
- 是否已发布、真实账号登录及应用业务验收分别核对。本页不是生产执行或凭据开通授权。

相关实现：`cloud/connections-api.mjs`、`cloud/connections-store.mjs`、
`cloud/deployment-api.mjs`、`cloud/connected-api.mjs`。
操作验收参考 [连接手测](deployment-connections-testing.md)；管理鉴权见
[私有管理](private-cloud-management.md)，现行进度见 [开发接续](development-plan.md)。
