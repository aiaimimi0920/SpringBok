# SpringBok 当前范围与开发接续

核对日期：2026-12-03。本页保留当前架构、未完成边界和协作规则，不再累积已完成任务的
领取记录、测试次数、临时故障与逐次发布流水。历史过程使用 Git 与对应 PR 查询；源码、
精确版本测试和真实运行回执优先于文档描述。代码已实现不等于已部署或业务验收通过。

## 当前任务

**SEC-06：依赖合并与安全告警复核；负责人：本轮 Codex。** 在当前主干验证 #28、#29、#175、#178、#179 的组合，
修正测试依赖锁和版本合同，按现有用途记录告警处置与验收；不部署、不更改授权或扫描策略。
见[安全告警修复方案](security-remediation.md)。本地三份 npm 锁审计零告警；Linux 合同 438 通过、10 跳过，
workerd 326 通过，补强出站字段断言后重验加入套件 6 通过。以合并 SHA 的 Actions 和安全重扫为准；
节点加入的两条数据流仍需按方案复核。未执行特权集成、生产部署或真实节点加入。

**API-05：永久管理授权；负责人：本轮 Codex。** 管理 API 与 Node 客户端支持显式 `expiresAt: null`，
保留原限时授权、签名确认和撤销能力；不修改线上配置，不签发密钥。
本地 workerd 管理合同与双入口文档检查通过：一年前签发的永久授权重启后可写，轮换后旧 key 被拒，
变更期限后旧会话签名与旧计划失效。完整门禁见对应 PR；发布、配置与真实调用仍待另行授权。

**API-04：管理操作 API 与部署对账；负责人：本轮 Codex。** 按 #177 未启动重派、#174 未知升级登记和删除核对历史，
为正式管理界面的业务操作提供独立、固定 owner 的脚本入口，共用原校验和确认流程；优化单实例读取，
修正删除状态下的操作提示与回执持久化错误处理。保留原部署 key 和机器委托范围，不发布、不配发凭据、不操作线上任务。
已实现[管理 API 与 Node 客户端](../ai-docs/management-api.md)。本地 workerd 覆盖管理路由对照、签名隔离、
加入、删除丢响应、持久化失败与 257 条历史投影；修正域名迁移夹具跨会话 CSRF 后部署 key 定向通过。
SQL 仍可能扫描历史，未测线上耗时与费用。完整门禁见对应 PR；下一步须另获授权才可发布、配置管理授权和做真实验收。

**API-03：部署 API key 的未启动任务受控恢复；负责人：本轮 AI。** 为独立 `/api/v1` API key 开放 `POST /api/v1/deployments/restart-plan` 与 `POST /api/v1/deployments/restart-submit`，严格限定原 owner 的 `deploy` / `update` 任务且未消费一次性许可（`permitId === null`、零秘密交付、GitHub 首次 run 终态失败、最多 3 次、旧 `runId` 永久隔离、保留原账号执行 lane），继续拒绝 `preview` / `destroy-preview` / `repair` 与已领取许可的任务；同步更新 `ai-docs/api.md` 共享参考与 workerd 合同测试。

**SV-OBS-01：未知升级的现场状态登记；负责人：本轮 Codex。** 只对账原单账号 Workers 实例的活跃版本和 D1/KV 绑定；原回执、数据保全状态、资源锁与升级资格不变。不重新发布应用。
本地 55 项相关合同测试、Chrome 管理页登记流程和双入口文档检查已通过；控制面发布及真实实例登记尚未执行。

**OPT-14：独立部署并行；负责人：本轮 Codex。** 单账号 v2 Workers 在隔离的仓库环境与资源上并行；
保留原任务恢复、资源所有权和旧账号锁，套件、多账号、删除不放宽。不部署控制面。
本地 workerd 已验证同账号两份独立计划在任一完成前均派发，重启后按原任务读取不重复派发；
账号内最多四个并行名额，旧控制面不可接管。回退旧版本前须停止新提交，并用新版本核实所有并行任务均已收尾、释放名额；不可手动清空锁。真实云端吞吐与业务运行未测。

**NA-DOMAIN-01：同一受管实例切换正式域名；负责人：本轮 NAccount 迁移 Codex。**
只允许单账号 Workers 的显式注册 Zone 选择；保持旧实例、Worker、存储和秘密，预演不继承正式域，旧域占用不自动释放。
计划与提交各自核验 Zone 和 DNS，签名字段只允许登记域的显式差异；账户锁事务复核目标差集并保留旧域占用。
本地 workerd 的 9 组合同用例 86/86、双入口文档 6/6、示例与 Pages 构建通过，包括原实例后续普通更新、预演隔离和删除后不释放历史域。
补测账号通道忙时的恢复：保留原任务和已签名的域名选择；管理站恢复前重新核验 Zone、DNS、占用和计划摘要。恢复与部署 API key 两组定向合同 22/22 通过；不代表真实生产迁移已完成。
未扩大机器委托或应用 runner 权限。控制面基线已独立读回，候选合并、发布与 NAccount 生产回执是三个单独的验收点。

**OPT-13：资源容量核算；负责人：本轮 Codex。** 资源登记和自动准备沿用同一事务与
128 个名额上限；只统计已登记资源与未就绪计划的预留名额，不把历史计划搬入 Worker。
本地 workerd 已核对旧记录、未知/部分创建、容量边界与损坏拒绝。2,048 条合成历史只返回一行预留汇总，
SQLite 仍扫描历史；不新增索引表、不改审批。本轮未发布，生产延迟和费用未测。

### 前序任务及当时的授权边界

**OPT-12：连接设置中的派生仓库状态；负责人：本轮 Codex。** GitHub 账户或派生仓库
变更后读取一次连接快照，展示各仓库能否用于新部署并使用当前 revision；独立连接原位更新。
本地 Chrome + workerd 已复现旧版轮换后仍显示旧状态，验证了逐仓库结果、父停用与读失败后只刷新不重写。
不改凭据与部署鉴权。下一停点为独立的控制面发布与线上观察，本轮未使用生产身份。

**OPT-11：服务页恢复可见后的刷新；负责人：本轮 Codex。** 部署弹窗未关闭时延后补读，
关闭后只补一次完整列表，活动任务继续轮询，终态停止；不修改提交、回执、权限或线上配置。
本地 Chrome + workerd 已复现旧版停刷，并验证新版不会打断编辑、重复补读或因刷新派发任务。
下一停点为独立的控制面发布与线上观察；不把合成身份和数据当作生产验收。

**OPT-10：部署任务定点读取；负责人：本轮 Codex。** 已知 `taskId` 的提交去重、
状态回退和收尾按 owner 与任务主键取一条记录，公开任务列表只传任务标识和创建时间。
本地 workerd 已验证摘要字段与顺序、owner 隔离、缺失/损坏记录、重复提交不派发和回执收尾；
SQLite 查询计划确认定点读取使用已有主键索引。涉及实例最新任务的历史判断仍保留。
不改 schema、执行权限或线上配置；完整 Linux 门禁以对应 PR 为准，未测生产延迟或费用。

**API-02：独立 API 入口启用与永久 key；负责人：本轮 Codex。**
按本轮用户明确授权，为现有 API grant 增加 `expiresAt: null` 的永久有效表示，保留
限时授权的 90 天上限、owner 隔离、计划确认和撤销；更新 AI/Pages 共享接入合同。
验证并合并后，为现有控制面配置独立 API hostname 和 owner 授权，将原始 key 仅保存到
用户指定的本机秘密目录，并验证真实 key 会话、只读索引及鉴权拒绝。具体服务的部署、
更新和删除不属于这次入口启用；私密路径与凭据不进入公开文档，发布回执放对应 PR。

**OPT-AUDIT-02：全仓审查与 API key 部署入口；负责人：本轮 Codex。**
以 `ce5a46f` 为起点，分片只读审查控制面、执行端、节点、管理界面及文档/自动化，
修复能够从真实调用链和回归测试确认的问题，并新增独立 origin、固定 owner、限期
API key 的部署入口，复用现有计划、确认和回执，不开放连接写入、删除与恢复。
保留授权、一次性执行、持久任务及 UNKNOWN 不重放语义。
功能边界、审查覆盖和保留问题见 [本轮审查](opt-audit-02.md)；API 合同见
[共享参考](../ai-docs/api.md)。
完成聚焦与完整门禁、AI/Pages 共享参考同步后走 PR 流程，
再按本轮用户授权更新现有 SpringBok 控制面并核对线上版本与访问边界。
本任务不触发业务应用部署、数据删除、节点安装或凭据开通；线上发布保留实际配置与绑定。

**OPT-09：单账号同实例未初始化更新任务的受控恢复（`account-lane-busy` 恢复闭环）；负责人：主 AI。**
当同一云账号存在在途任务占用 `deployment_lane` 时，同实例 `update` 在 `vault.reserveDeployment` 后因 `account-lane-busy` 拒绝认领锁而停留在 `preparation-unconfirmed`（`ConnectedDeployment` 未初始化、零云写入、零工作流派发）。扩展 `preparation-recovery.mjs` 支持单账号未初始化 `update` 的一次性受控恢复：在 `resume-plan` 前置校验账号执行通道已空闲且原任务未占锁，避免通道仍忙时误消耗一次性恢复栅栏；从可信父任务与固定提交重建更新计划并强制核对原 `record.digest`（SHA-256），原子记录 `recovery` 防止二次恢复；同步更新共享生命周期参考与确认提示文案。

**OPT-AUDIT-01：复核 OPT-01～OPT-08；负责人：本轮 Codex。** 以 `de3d6ba..d8c2b6d` 为审计范围。
已修复迟到回执、归档 run 隔离、修复制品判定、派生凭据与秘密大小边界、预升级清理收尾、
版本切换与文档渲染；未改没有确认回归的节点采集与账本设计。WSL Node 22 Worker 协议套件、
共享文档测试及构建、合成 Chrome 服务流程已验证。未部署控制面、未执行生产任务或真实回执重放；
真实供应商行为和 Btrfs 实机容量未验收。

**OPT-08：外部节点采集与账本优化、Pages 文档构建增强及 CI/测试流水线加固；负责人：主 AI。**
支持 Linux Btrfs 子卷根挂载（`/@`）容量采集并在默认 30s 采集循环中消除系统定时器提前唤醒抖动；对未变更节点账本跳过只读心跳的 O(N) SHA-256 重复计算（保持内部 probe 账本 100 条边界与篡改必拒不变式）；增强 `pages/build.mjs` 支持跨文件 `#anchor` 链接、`site.json` 源映射、转义竖线表格、连续行合并单 `<p>` 与侧栏分组标题，移除文档测试中的明文个人标识字面量；补齐浏览器截图目录环境变量、将 `local-neuro-ui.mjs` 纳入浏览器工作流、启用 CI npm 依赖缓存、在 `admin-fixture.mjs` 进程级复用合成 RSA 密钥对与打包脚本，并新增 `tests/cloud/package.json` 用例完整性基线校验。OPT-01～OPT-08 已随 PR #159 合并（审计基线 `d8c2b6d`）；合并不代表已部署。

## 1. 产品范围

SpringBok 控制面运行在 Cloudflare Workers，当前聚焦部署，不以大运维面板为前置。

- **SBA 部署主链**：连接 GitHub/云账号 → 选择应用固定提交 → 配置目标、资源和公开字段
  → 审阅确认 → 固定 GitHub Actions 执行器运行应用 SBA → 收取认证回执。
  已有同实例更新、独立验证、隔离预升级、显式修复、受控清理及只读删除核对；支持条件
  以 [共享生命周期](../ai-docs/lifecycle.md) 和 [部署声明](../ai-docs/deployment.md) 为准。
- **外部服务器路线**：目录、加入、分角色凭据、出站控制客户端、systemd 用户服务、心跳
  及有限指标上报已有实现；不等于任意业务部署 Agent、多服务器业务验收或完整监控产品。
- 应用负责构建、备份、迁移、发布和业务验证；平台认证、编排并记录，不推断应用数据结构。
  旧 fixture 的 gateway/forum/game/account ID 不是真实应用部署配置，不隐式重命名或复用。
- Gateway、Platform、AssetLibrary、独立 Rauthy、可选 Crow 只读查询的目标见
  [自有服务接入边界](owned-service-deployment.md)；Hook/Loom 是桌面访问方。
  某个 SBA 应用成功不证明这些独立接入已完成。

历史授权不是当前生产操作许可。开发任务、部署、购买、凭据开通与破坏性操作分别核对。
本轮只修改并验证仓库，不发布控制面、不安装节点、不操作业务数据，也不自动启动下文未完成工作。

## 2. 当前源码架构

```text
管理页 → Worker / Access / owner / Origin / CSRF
  → ConnectionVault：连接、业务秘密、资源登记、计划与任务索引
  → DeploymentLocks + ConnectedDeployment：占用、执行任务、一次性许可
  → 固定 GitHub Actions executor → 应用 SBA → 认证 artifact / 回执

独立保留：
  SbaDeployment：固定 policy 的既有任务链
  OwnerCatalog + NodeMailbox：服务器目录、加入、角色控制与心跳
  NodeTelemetry：独立角色授权、有限 latest 指标
  TargetMailbox + Node 出站桥 + Komodo fixture：固定联调
```

入口：`cloud/worker.mjs`、`cloud/admin.mjs`、`cloud/deployment-api.mjs`；
派发：`cloud/connected-api.mjs`；执行与回执：`src/sba/`。
SBA 主链不依赖 Komodo、节点加入或 NodeTelemetry。功能默认值不代表实际线上启用状态。
旧固定 policy 链不随连接设置自动迁移，不能改写旧任务、许可或未知回执来获得新执行机会。

`cloud/wrangler.jsonc` 绑定八个 SQLite Durable Object：TARGET、REGISTRY、NODES、
TELEMETRY、SBA_TASKS、CONNECTIONS、CONNECTED_TASKS、DEPLOYMENT_LOCKS。
控制面未接入 D1/KV/R2 binding；应用部署可使用这些资源，两者不可混淆。未来采用新存储
须明确唯一写入职责、事务和恢复边界，不因整理移除旧类/迁移或丢失持久任务与幂等语义。
KV 不作为互斥与批准消费的权威来源，指标 latest 不是无限历史库；详见
[存储边界](storage-architecture.md) 与 [执行隔离](execution-architecture.md)。

## 3. 现行文档入口

| 读者/主题 | 入口 |
| --- | --- |
| 应用接入、文件、字段与可测试示例 | [AI 接入入口](../ai-docs/README.md)；Pages 渲染同一参考源 |
| 连接运行、秘密与回退边界 | [连接与资源](deployment-connections-plan.md) |
| 管理鉴权与启用 | [私有管理](private-cloud-management.md) |
| 执行器与可信传输 | [执行器](sba-runner.md)、[GitHub 传输](sba-github.md)、[固定任务控制](sba-cloud-control.md) |
| 服务发现、准备、导入、更新、修复与删除 | [服务生命周期](service-lifecycle.md)；字段与应用动作见共享参考 |
| 界面与请求预算 | [Neuro 规范](ui-design-system.md)、[请求效率](ui-request-efficiency.md)、[用量视图](resource-usage-views.md) |
| 节点路线 | [加入](node-enrollment.md)、[凭据](node-credentials.md)、[通道](node-channel.md)、[安装](node-installation.md)、[用户服务](node-user-service.md)、[指标](node-telemetry.md) |
| 安全与发布检查 | [安全质量基线](security-quality-baseline.md)、[报告规则](../.github/DEVELOPMENT_SECURITY.md) |

协议事实以源码为准；新增字段同步共享参考及源码合同测试，不维护第二套历史字段表。
历史 M2/M6/M10 集成 JSON 与 fixture 回归仍有消费者，本轮不删除、覆盖或冒充当前验收。
Komodo 仍需独立评估，不捆绑上游实现或作未经审阅的许可结论。

## 4. 未完成与需重新核实的边界

下表不是自动开发队列，也不把旧计划中的“待办”当成今天仍然缺少代码。
接续时先查对应源码、PR 和实际实例；不得因删除过程文档把未验收事项改为已完成。

| 范围 | 接续边界 |
| --- | --- |
| NAccount | 历史 SV-11 / PR #103 已记录同实例 3.2.5 更新及独立 verify 成功，不再保留早期“尚未首次部署/升级”的过时停点。该记录不证明当前版本或所有登录场景；真实收件、账户登录、短信/外部 OAuth 的后续验收需查应用项目新证据。 |
| EasyProxy | EP-OPS-04 已记录旧登记退役；EP-OPS-06 / PR #147 已记录 1.0.23 原回执认证成功及单次 1.0.24 update 提交。1.0.24 最终应用回执与线上版本需查应用侧后续证据，本轮没有重新核验云端。不得重放旧恢复或以删除文档代替任务核对。 |
| EasyEmail | EMAIL-10/11/12 的部分清理恢复、精确删除核对与邮件 DNS 边界已有代码；原测试副本/旧实例真实清理、正式重建、邮件收发是否完成，须查询新鲜应用与平台记录。不能把早期 unknown 当无副作用，也不能将合成 provider 回归写成实际删除成功。 |
| 外部节点凭据与维护 | N04/N05/N10 的轮换、撤销、安全升级尚无完整产品流程；N06-S02 隔离执行依赖装配、N09 完整环境预检查须独立设计/验收。已有控制 probe 和用户服务不能代替这些工作。 |
| 外部服务器业务部署 | D06–D22 中的真实资源 resolver、多组件执行、业务备份恢复、任意业务启动/停止等并未因 SBA 云部署完成而全部完成；自有目录仍非可执行计划。继续前重新限定所需切片，不照搬旧路线整表开发。 |
| 监控扩展 | CPU/内存/磁盘/网络采集及 latest 小详情已实现；M05、M07–M13 的完整主机信息、多机总览、趋势、持续健康、日志和告警不属于已完成的部署主链，也不是当前部署前置。 |
| 真实环境与恢复 | V01/V02 固定节点链、V03 多机隔离、V04 外部业务全链、V05 跨端故障演练、V06 平台自身数据备份恢复仍需独立证据。Worker 发布/回退已有实际历史，不再称“尚未发布”；长期恢复保障不能由 DO 重启测试替代。 |
| 可选能力 | 控制面 D1/KV/R2、终端、文件/数据库/主机管理及广泛多角色系统按需求决策，不是清理任务的附带开发。 |

详细历史可从提交任务 ID、PR 或 `git log -- docs/development-plan.md` 追溯；不在当前树
复制整个交接日志。历史应用源码 pin 仅是当时依据，不代表当前稳定版本或部署许可。

## 5. 子任务交付规则

1. 读取真实工作树、直接相关源码/测试及前置条件，保留其他人的修改；一次领取一个
   可独立验收子任务，记录 ID、负责人、范围、验收条件与不做事项。
2. 做最小完整变更，保留权限、secret 边界、写前记录、取消、幂等及 UNKNOWN 不重放语义。
   合成测试身份不是人类批准，健康端点不等于完整业务验收。
3. 运行与改动相称的已有验证；记录真实失败/跳过和未验证边界，不重复无变化的已通过检查。
4. 按实际 diff 检查 AI/Pages 双入口影响；共享参考更新即同时更新两种阅读入口。
   文档删除同步修正链接和导航，不为凑文件数复制定义。
5. 立即 scoped commit/push，提交信息包含任务 ID，核对远端 SHA。不得批量暂存其他人的
   修改或等整个阶段完成再提交。精确 PR head 审阅和适用 CI 通过后正常合并，复核 main。
   不绕保护、不重写他人历史；受阻时明确记为待推送/待合并。
6. 本页只保留当前停点与有效边界，最终 SHA/验证回执放对应 PR；任务结束后不再增加
   大段过程记录，也不为引用自身 SHA 循环提交。生产部署与业务验收单独报告。

| 改动层 | 验证入口 |
| --- | --- |
| 文档与示例 | `node --test pages/docs.test.mjs`、`node pages/check-example.mjs`、`node pages/build.mjs <新的空输出目录>`；相对链接/锚点、UTF-8 无 BOM、`git diff --check` |
| 本地契约/执行 | Node.js 22+；`node --test tests/*.test.mjs scripts/ci/security-baseline.test.mjs`，Linux-only 日志测试在 Linux 验证，不删除平台保护来求绿 |
| Worker/身份/持久化 | 测试环境 Node.js 22 系列至少 22.19.0；锁定依赖安装后 `npm test --prefix tests/cloud`；真实 workerd + 合成身份不是线上 Access 登录 |
| UI | `.github/workflows/demo-browser.yml` 中受影响脚本；共享布局跑四页 Neuro 回归，合成 provider 不是生产业务 |
| 自动化/安全 | 仓库合同、固定版本 actionlint/Gitleaks、现有依赖/CodeQL/OSV 流程 |
| 真实节点/云操作 | 明确授权、精确版本、对应专题流程；不自动 dispatch 特权集成或执行公开示例中的云操作 |

临时脚本、日志和产物优先放 `C:/Users/Public/nas_home/AI/GameEditor/linshi`。
应用接入期间新增或修改的源码、配置、文档使用 UTF-8 无 BOM；不提交秘密或私密部署日志。
