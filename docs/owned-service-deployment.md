# 自有服务接入目标与未实现边界

SpringBok 当前以 [SBA 接入](../ai-docs/README.md) 为部署主链，应用负责迁移与业务验证。
本页仅保留自有服务的特定目标，不是可执行配置、当前部署清单或生产授权。
旧调研的本地路径、版本快照及交付过程通过 Git 查询，不据其推定当前应用源码。

Gateway 的 [VPS 与 Compose](../ai-docs/vps.md) 有两条互斥路径：SSH 主动推送（公网直连或 Google Cloud IAP）使用独立 `gateway-standalone` 审核快照，允许复用仓库、摘要与主机架构匹配的本地镜像，从空目录创建新栈，仅管理平台创建的实例；旧出站节点仅对本地审核过的目录与镜像工作。两者均不复用历史 fixture，也不能从示例推断线上项目名、卷类型、部署摘要或是否启用。

## 服务职责

| 目标 | 要求 |
| --- | --- |
| Gateway | 核实实际运行模式、上游、访问控制、固定制品与真实路由验收；健康端点不等于业务成功 |
| Platform | 身份认证与业务账户/权限分离；核对 OIDC issuer/回调/会话、业务数据库、组件及迁移顺序 |
| Rauthy | 独立机器或平台上的身份服务，不开发其本体；固定审阅版本与不可变制品，独立登录域名/TLS、数据库、密钥和恢复 |
| AssetLibrary | 轻量应用配合托管 PostgreSQL/对象存储；核实现行拓扑，不照搬旧重型 Compose，也不默认再部署一套数据库 |
| Crow（可选） | 仅授权数据源的只读查询，不安装采集器或写入链路；未启用不阻断其他服务 |

Hook/Loom 是桌面访问方，不安装到服务器。调用关系以各仓库事实为准，不能假定所有服务
都依赖 Gateway 或已支持 Rauthy。用户此前确认的旧账号无数据仅免除那批旧账号迁移，
不免除新身份/业务权限关联验证，也不授权丢弃未来数据。

## 静态目录不是部署适配器

`node scripts/owned-catalog.mjs` 读取 `catalog/owned-services.json`；退出码 0 仅表示结构
检查通过。`src/owned-catalog.mjs` 对选中产品仍返回 blocked，`executionReady` 和
`executable` 始终 false。Crow 默认 not-selected；Hook/Loom 不在该目录中。

目录中的 source pin/path 是历史源码声明依据，不是当前稳定版本、可信在线库存、镜像
构建证明或实际资源绑定。完整 SHA 以 JSON 为准，不在 Markdown 重复维护；更新 pin
前必须重新核实对应源码、依赖与运行契约。bindings 保持 null，secretRefs 只是符号，
不能手填 ready、目标 ID 或秘密值绕过认证 resolver。

多组件迁移与常驻服务的依赖顺序、可信资源解析、制品/数据兼容和整组计划适配尚需独立
实现与验收。原 gateway/forum/game/account fixture 身份和回归继续保留，不能改名冒充
真实应用，也不能用任意 shell 绕过单 Deployment 与多组件之间的差异。

## 身份与数据隔离

Rauthy 使用独立运行目标与外部托管 PostgreSQL；目录 policy 要求 `hiqlite=false`、
`tls=require`、`verifyCertificate=true`、`caRef=rauthy.postgres-ca`。这些不是可直接启动
的配置，实际键名和 CA 必须按所选版本验证，禁止关闭证书验证或回落明文。
Rauthy 独占身份库、初始化材料、签名/加密私钥与备份；Platform 不访问或挂载身份数据，
不复用其数据库凭据；公开 JWKS 只提供验签公钥。

Platform 目录固定源码对应的接入边界是：Web 持有自身 OIDC client secret、独立本地
会话密钥和内部服务 token；account-api 使用业务数据库及内部服务鉴权，不持有身份库
凭据或 OIDC client secret。Web/account-api 的 issuer 必须逐字一致，包括尾斜线。
TLS、代理头、客户端登记和回调须按实际域名验证；本地退出不等于上游全局退出，上游
撤销也不自动证明本地会话立即失效。会话时限以实际应用版本核实，不沿用调研数值。

## 接入验收

取得固定镜像/架构、独立目标、完整配置及秘密引用后，验证测试与生产隔离、迁移顺序、
业务功能、数据库/卷/对象备份恢复。组件成功不等于产品成功，镜像回滚不等于数据回滚；
失败或未知结果阻止晋级和自动重放。目录结构测试与合成协议测试不能代替这些验收。
购买、配置凭据、真实部署与破坏性数据操作仍须对应授权。

## 应用专有接入边界

### NAccount

NAccount仅首次 deploy 在迁移后、Worker发布前创建用户，并按真实 super_admin 角色赋权。
规范化同邮箱（含软删除）已存在时拒绝，不覆盖密码。emailVerified和MFA验证状态仍为初始值。
用户创建和赋权是两次D1 REST写入，不声称事务：部分写入或回执不确定会停止为unknown，禁止自动重试。
实际管理员登录、邮件和MFA必须单独验收；初始化读回成功不是登录验收。

历史 admin-only 修复只补发管理后台，不重建资源、迁移、改密码、提权、轮换密钥或更新认证 Worker；发布前拒绝未知漂移。SV-08-S04（2026-10-09）已记录固定 3.0.3 修复回执和用户实际登录成功，原 unknown 保留；详细任务/run/源码身份通过 `git log -- docs/service-repair.md` 查询，不将该验收当作当前全部功能完成。

### EasyProxy

将 EasyProxy 云端整体接入 SBA：Aggregator 定时刷新、MiSub Pages/Functions、ECH Worker
以及 D1/R2 属于同一云套件；本地 EasyProxy 是消费者，不在此云部署任务内。
保留现有 Pages 架构，不隐式接管、覆盖或删除当前生产资源。

EasyProxy 的 .sba 必须实现 deploy/update/verify/preview/destroy-preview；更新先保留
加密备份，再做 expand-only 迁移并读回原数据；预升级使用数据副本和独立资源，默认禁用
定时刷新及外部副作用。Actions 的周期刷新必须从实例批准 SHA 取代码，不以默认分支漂移
代替版本升级。现有生产迁移/导入和控制面上线独立验收，不包含在本地合成测试中。

#### 私有构建与实查试点（按环境单独启用）

1. 核对已批准的 Linux 执行器 SHA、受保护标签、工作流及 SDK。EasyProxy 仅在准确提交的受保护标签执行无秘密预检。核对其 `sba-preflight.yml` Git blob、仓库和工作流数字 ID，使用 `selected` 仅选择 EasyProxy 且在仓库条目填写试点的 `environment`；仓库大小写与计划一致。先更新控制面再下发限定策略，旧版本不接受新字段。不要在共用控制面直接强制整个仓库预检，否则同仓旧版也会受阻。转正式环境前单独审阅业务绑定和策略，不靠改环境名迁移。
2. 基于 `pilots/easyproxy/publisher.example.jsonc` 配置独立运维 Worker。`SBA_EXECUTOR_GITHUB` 只复制控制面已核准的 `github` 配置 JSON，`SBA_PREFLIGHT_POLICY` 和控制面使用同一规则；只授予专用 `SBA_BUILD_GITHUB_READ_TOKEN` 读取该仓库 Contents、Actions 的权限。单独创建或选定私有制品桶作为 `SBA_BUILDS`，禁止复用业务桶。保留无公网路由、无预览地址，仅可信运维调用方可绑定。
3. 独立使用已审阅工具和批准源码重建，核实 Linux 锁、工具、编译参数与 manifest 的摘要一致。`EP_APPROVAL` 是固定 JSON：`sourceSha`、`approvedRunId`（成功首轮 run 整数）、`expectedSha256`（独立构建原始文件 SHA-256）和 `pipelineDigest`（`cloud/sba-control.mjs` 的 `sbaDigest(manifest.pipeline)`）。运维绑定 `POST https://publisher.invalid/edge`，`Content-Type: application/octet-stream`，正文仅原始文件，最大 3 MiB。成功返回 `buildKey`；不接受 URL 或候选提供的审批字段。失败时先核原 run、索引和对象，不重发部署。每次更换提交或 run 都要重新批准。
4. `engine.example.jsonc` 的 `EP_TARGET` 固定实例、环境、`sbaDigest(plan.configuration)`、账号、Worker、业务桶和 **由批准清单独立计算** 的 EasyProxy inventory 摘要，不从待核验标签反推。`EP_WORKER_READ_TOKEN` 仅限 Worker 读取。控制面绑定 `SBA_ENGINE` 指向此私有服务、`SBA_BUILDS` 指向专用桶。该单目标服务拒绝范围外调用；有其他 pipeline 应用或原有恢复服务时先做独立分流，不能直接替换。不要开启通用 writer 移交。
5. 先在获准的独立实例跑全量，再对同实例用递增版本、不同提交、相同模块跑更新。核对认证回执、`skip`、写前后检查点、备份和保全，记录提交至结算、排队、制品、执行与核验时间。仅在隔离资源演练中断；核对原 run 已结束、审计进程退出、R2 writer/ETag、七项资源、数据清单与 MiSub 实况后，才可能另行批准精确恢复。未取得业务证据不得放锁。分别记录故障发现至恢复验证与恢复任务执行时间；静态命中不意味着免发布、免刷新或已测得提速。

**未领许可的恢复**：只取消身份和请求摘要已核准的隔离排队运行；无法核准就放行原任务并观察，不补发。核实原运行已取消、无许可、无结果、无业务写检查点，才走 `restart-plan`、`restart-submit`。核对任务 ID 与请求摘要不变、新旧 run 分离且旧尝试留档，再独立验证。用同一时间源记录原运行结束至新运行创建、结束及独验结束；重派后的 `timing.totalMs` 不是整个恢复窗口。该场景不涉及业务锁移交，也不计为 `recover`。

#### SBA-EP-03：确认边界与双目标

私有核验器可同时配置原 `EP_TARGET`、`EP_WORKER_READ_TOKEN`、`EP_STORE` 与另一组 `EP_PRODUCTION_TARGET`、`EP_PRODUCTION_WORKER_READ_TOKEN`、`EP_PRODUCTION_STORE`。每个目标独立批准，额外固定 `inventory`（平台七项有序资源）和 `approvedEdgeSha256`（独立构建摘要）；核实各 R2 绑定确实指向相应业务桶。原单目标只做模块核验仍可不绑定桶。不要为试点与正式实例共用读取令牌，不启用公开路由。只有审查过所有绑定和受影响应用后，才可显式启用恢复。见共享生命周期与预检说明。

确认权不同于业务写权限：只向已完成操作的私有路径条件创建 `confirmation-owner.json`；不改业务锁，不重建、不发布。仅应用持有部署签名密钥并执行最终复验、写 `confirmation-closed.json`。原 update 未提交、审计清理不明、writer 非空、凭据或现场漂移时保留原证据，不提供自动接管或重试。
