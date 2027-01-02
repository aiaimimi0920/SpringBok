# SpringBok 当前范围与开发接续

本页只保留接续工作需要的范围、约束和验证入口。旧任务按 ID 查 Git 和对应 PR；线上状态必须另查目标环境、原任务及认证回执，不能从历史授权或示例推断。

## 当前任务

**VPS-18 · Codex（本地隔离验证通过）** [受管 Nginx](../ai-docs/vps.md) 支持按实例绑定、部署 key 现场差异、仅片段或联合更新、恢复和只读核对。workerd 定向 54 项、Linux 合同和安全 495 过 14 跳过、文档 6 项、示例及构建通过。[隔离 KVM 证据](ssh-nginx-test.md)含真实 SSH、Compose、Nginx、两类恢复和跨 reload 流式连接。后端为协议探针。下一步核对 PR/main，另在有权限的隔离 VPS 验真实 Gateway、IAP、持久化与限流容量。未发布控制面或修改生产。

**VPS-17 · Codex（本地定向通过）**：[Gateway SSH 发布列表和标签预览](../ai-docs/vps.md)共用控制面 GitHub 认证，保留无凭据环境的匿名读取、完整标签提交与镜像校验。生产旧版复现列表和预览 409。workerd VPS、部署 Key、管理 Key 和管理站 55/55，发布解析和重定向拒绝、文档 6/6、示例及构建通过。下一步核对 PR/main 检查、控制面发布及真实 Key 预览。不提交 Gateway 任务，不改 VPS 配置。

**VPS-16 · Codex（本地完成，待 PR 和线上验证）**：[普通部署 key](../ai-docs/api.md) 按 owner 和精确目标授权 SSH Compose，复用 SSH 账本、短票、现场回执及恢复锁。Linux 云 378/378，根合同与安全 493 过、14 跳过，新增跨端口隔离后部署 key 定向 6/6。管理站与 VPS 浏览器、SSH 指纹回环、文档 6/6、示例及构建通过。[隔离实测](ssh-compose-test.md) 在本地 Linux、OpenSSH、Docker Compose 完成 HTTP 服务首装、错误镜像拒绝、同实例升级、独验和回滚，独立 Nginx 副本配置未变，HTTP/SSE/WS 冒烟通过。未验证真实 IAP、生产 Nginx、限流容量或真实 Gateway 升级。固定的 Gateway 模板到 012，当前上游已增加 013，跨仓最新模板比对不通过，保留原实例绑定。下一步核对精确 PR/main CI，另审迁移及线上授权与验收。未发布或修改生产配置。

**VPS-15 · Codex（本地定向通过）**：[Gateway 版本预览](../ai-docs/vps.md)改用完整 Git 标签引用，兼容仅按摘要预取的唯一镜像，区分 GitHub、仓库读取和镜像检查失败。真实带认证只读请求复现旧路径 422、新路径 200；匿名请求遇限流。workerd VPS、Linux SSH/IAP 12 项、直连与模拟 IAP 回环、文档 6 项、示例及站点构建通过。Linux 容器全测：云 369/373（root 触发节点保护），LF 根合同及安全 492 过、14 跳过、1 败（缺 systemd-analyze）。下一步核对 PR/main Linux CI；未发布、未验真实 VPS，不改凭据、模板或业务实例。

**SBA-SUP-02 · Codex（本地完成，待 PR 和线上验证）**：管理 API 显式指定失败运行，重验 GitHub 和无许可状态，原子冻结并归档旧运行，再从成功基线替换单账号无附加资源的升级。保留永久资源键，不改变限额、执行器或凭据。共享管理 API 和验证文档同步两入口。Windows 定向恢复 10/10，文档 6/6、示例与站点构建通过；云套件 347/373，含 Linux 专用节点测试失败，SSH 单项连接中断后定向复测通过；跨平台全量 Node 在 Linux 专用路径报错且 HTTP 测试未正常收尾。下一步核对精确 PR 和 main 的 Linux CI，再验证受管升级、旧运行归档和公网结果。

CTRL-DR-01 首轮 CodeQL `Potential file system race condition`：改为单一文件句柄独占创建、同步、限长读取与回验，不按路径二次打开。

**CTRL-DR-01 · Codex（本地验证通过）**：[受控身份映射与代码晋升](private-cloud-management.md)、[按 owner 导出加密恢复索引](../ai-docs/management-api.md)。workerd 身份及两类 key 46 项、VPS 17 项、加密与模拟晋升 4 项、文档与安全合同 21 项、示例、构建及 actionlint 通过。已只读核对已发版本的绑定类型。下一步审查 PR/main；未在线切换身份、导出数据或执行新晋升脚本，不是全库恢复演练。VPS-14 已合并 #220，main `65ccca1` 16 项通过；线上仍为 `a9b5e4d`。

VPS-14 首轮 CodeQL 标记重复键反例中单次字符串替换；改为从首字符切片构造样本，保留相同的拒绝断言。

**VPS-14 · Codex（本地验证通过）**：公开仓库固定提交的 [`.sba/vps.json`](../ai-docs/vps.md) 声明、SSH 预览和执行复核；限已批准的无状态 HTTP 镜像，保留 Gateway 与原有手工摘要。workerd 与文案 18 项、Linux 9 项、Chrome VPS 与四页 Neuro、文档 6 项、示例及构建通过。下一步核对 PR/main；未上线、未实测真实业务仓库或 VPS。VPS-13 已合并 #219，main `73fe1af` 16 项通过。

**VPS-13 · Codex（本地验证通过）**：[SSH 单次派发](../ai-docs/vps.md)、远端脱离连接与持久回执、独立闹钟只读恢复。workerd 21 项含真实闹钟、重启与丢响应，Linux 分离进程及模拟 Docker 等 10 项、直连与模拟 IAP 回环、文档与安全合同 21 项、示例和构建通过。下一步核对 PR/main；未实测真实 VPS，不重放或自动回滚。#218 已合并；控制面已发布至 `a9b5e4d`，管理读回通过，不含本任务。

**SBA-READ-02 · Codex（本地验证通过）**：SQLite 实例表达式索引覆盖单实例生命周期与准备恢复，最新父任务只取一行，需要完整版本链时只查同实例。257 条记录的 workerd 查询计划命中 `deployment_instance`，无全表扫描或临时排序；旧记录、损坏数据、并发与恢复等 125 项、文档 6 项、示例和构建通过。下一步复核 PR/main；不缓存授权，未发布或测生产规模性能。VPS-12 已合并 #217，main `a9a22f9` 16 项通过。

**VPS-12 · Codex（本地验证通过）**：按所有者分离 [SSH](../ai-docs/vps.md) 与 SBA 的闹钟，保留唯一任务账本、排队取消与旧闹钟接续。workerd 19 项覆盖隔离、重复触发、所有者边界和 SBA 排队，Chrome VPS、文档 6 项、示例与构建通过。下一步复核 PR/main；未迁移凭据、引入远端守护进程、发布或实测长时 SSH。VPS-11 已合并 #216，main `98aaa79` 16 项通过。

**VPS-11 · Codex（本地验证通过）**：[SSH 与出站节点](../ai-docs/vps.md)新增固定故障码、限已证实结束且现场恢复的管理员收尾、终态归档。workerd/Compose/UI 文案/IAP 21 项，Linux 节点、远端脚本、打包及共享日志 31 项，SSH 直连与模拟 IAP 回环、Chrome VPS 与四页 Neuro、文档和安全等 22 项、示例与构建通过；覆盖第 101 次、重启与防重放。下一步复核 PR/main；未发布或验真实 VPS，不自动清理、回滚或放行无证据任务。

VPS-11 首轮 PR 的 `contracts` 指出共享日志已不属于 M6/M10 未变输入。已按原机制登记两个 evolution 清单，不改历史证据和原哈希；Linux 干净树复测含历史控制台 65 项通过。

**SBA-INBOX-01 · Codex（本地验证通过）**：服务页按实例去重[待处理项](../ai-docs/management-api.md)，分列未确认、实际持锁、恢复候选、待验证和失败；保留原确认权限与父子回执。定向 workerd 75 项、管理端合同 10 项、并行槽隔离复测、Chrome 轮询/验证/排队/生命周期、四页 Neuro、文档 6 项、示例和构建通过。下一步复核 PR/main；未发布控制面，真实多账户和人工验收另验。

**SBA-CHECK-01 · Codex（#214 已合并，main 120e376 检查通过）**：首装和升级[确认前体检](../ai-docs/management-api.md)聚合连接读取、资源归属、通道、构建证明及固定执行器，阻断项不签票，出队登记前重验。定向 workerd 与管理端合同 73 项、Chrome 确认与排队、自动资源升级、生命周期、四页 Neuro、文档 6 项、示例及构建通过。未发布控制面，不证明真实写权限和 runner 容量。

**SBA-QUEUE-01 · Codex（#213 已合并，main a144522 检查通过）**：[管理端限时排队](../ai-docs/management-api.md)覆盖首装与更新，等待不占锁，取消与出队登记互斥，重验失败停止，已登记不重派。定向 workerd 和管理端合同 83 项（含路由清单修正后复测）、Chrome 排队与原票确认、四页 Neuro、文档 6 项、示例及构建通过。未发布控制面，真实并发与跨账户排队另验。

**SBA-STATUS-01 · Codex（本地验证通过）**：管理站分别呈现部署与独立验证回执；按原节奏核对未确认的验证派发，读取失败不沿用操作权限，恢复中的异常父版本不作已确认版本。见[验证排错](../ai-docs/validation.md)。模型、界面合同和独验 workerd 13 项，Chrome 轮询、独验、修复、生命周期、删除、四页 Neuro，文档 6 项、示例与构建通过。下一步核对精确 PR 与 main 检查；未改变后端、锁或派发策略，合成回归不代表线上验收。

**SBA-LANE-01 · Codex（#211 已合并）**：连接部署登记前只读核对所有账户和仓库通道，区分本次未尝试登记与已登记后的占用。管理端可定位同一所有者的阻塞任务；保留并发领取、未知结果和单次恢复边界，见[排错指南](../ai-docs/validation.md)。定向 workerd 121 项、本地合同 13 项、Chrome 提交与恢复、生命周期、四页 Neuro、文档 6 项及示例/构建通过。Windows 全量云测 327 过、26 败（含 Linux 限定；恢复夹具改为重启前读取响应后定向通过），根合同 365 过、114 败、17 跳过（含 Linux 限定、符号链接，终止挂起的 execution-http 测试子进程）。PR 与合并后 main 的 Linux 检查通过；未发布控制面，真实并发部署另验。

**VPS-10 · Codex（已实现，本地验证通过）**：SSH 受管 Gateway 可选择 50/128 MiB 两档 Responses 请求体上限。只重建原实例的同镜像 Gateway，保留鉴权、卷与依赖，不开放通用环境变量，不代管 Nginx。已验证预览绑定、配置读回、回执异常与恢复：SSH/IAP、Linux 模拟与跨仓 Compose、界面文案 19 项，VPS 与文档 16 项，直连与模拟 IAP 回环、VPS 浏览器流程、共享参考示例与站点构建通过。下一步核对 PR 与 main 检查、生产控制面版本和原实例回执，分别验证两条公网路径；以上不代表生产或模型调用通过。

**VPS-08 · Mimi**：为受管 Gateway 新装固定对象存储路径，并为旧实例提供显式的持久化操作。限定同实例同镜像、具名卷、旧目录无遗留文件、只重建 Gateway；不改账号、密钥、Nginx 或依赖。定向 SSH/Python 模拟 Docker、云任务合同、对象字节快照、浏览器及共享文档构建通过；真实环境另核，未在此提交内执行部署。

**VPS-07 · Codex**：SSH 自建 Gateway 已支持[稳定版选择](../ai-docs/vps.md)。预览核对 Release、标签提交、平台与镜像标签，确认绑定摘要，执行前复核，回滚仍只用原实例健康历史。本地 workerd 读取公开仓库获得 11 个候选并核对 V0.1.15 标签；定向 15 项、Linux 模拟 Docker、跨仓渲染、直接与模拟 IAP 回环、窄屏浏览器通过。Windows 云测 321 过、26 失败，与 VPS-06 失败同名。未发布、未更改凭据或流量。下一步另获授权后核验受管实例当前版本、鉴权与部署用户读取私有镜像的能力，真实升级单独确认。

**VPS-06 · Codex**：SSH 自建 Gateway 已支持[核验 API 鉴权与轮换静态 API 密钥](../ai-docs/vps.md)，保留原镜像、依赖及其余秘密；不接管旧服务。定向 13 项、Linux 模拟 Docker 与跨仓渲染、隔离容器 HTTP 探针、workerd 直连与模拟 IAP、窄屏浏览器流程通过。Windows 全量云测 320 过、26 失败（25 项与上轮同名，另 1 项恢复测试单跑通过）。未发布或更改线上凭据、上游和流量。下一步获授权后先核验原实例鉴权，真实换钥另行确认。

**VPS-05 · Codex**：修复 Gateway 首装在 workerd 读取固定模板前拒绝的问题。仅调整模板请求，不改变全局兼容开关、摘要或执行策略。按生产兼容日期在本地 workerd 复现并核验 13 个公开固定文件；定向 7 过、1 跳过（Linux 夹具）。下一步另核新任务回执，不重放原任务。

**VPS-04 · Codex**：修复真实 IAP v4 升级时的 `4021 invalid origin`。仅为固定 Google 隧道发送官方 CLI 的客户端 Origin。真实 IAP 对照已收到 SSH 握手数据，回归测试先红后绿，定向 8 项和 workerd 直连、模拟 IAP 回环通过。不扩大 IAM 权限，不改公网 SSH、旧服务或流量。真实 Workers 托管连接及新栈回执单独核对。

**VPS-03 · Codex（本地实现，默认关闭）**：SSH 主动推送支持公网直连或 [Google Cloud IAP](../ai-docs/vps.md)，专用服务账号加密托管，可独立轮换；精确核对仓库、摘要及 Linux 架构后复用 Docker 缓存。只管理自建实例。协议、保险库与任务测试、workerd 直连及模拟 IAP 的 Paramiko 握手、Chrome 窄屏和四页回归、模拟 Docker 与 Gateway 跨仓渲染通过。Windows 云测 320 通过、25 失败（含 Linux 限定），Linux 本地 LF 合同 474 通过、14 跳过、1 失败（缺 systemd-analyze），完整结果见 PR。未发布、未配置 IAM 或 SSH 账号、未切换现有服务。下一步另获授权后验证真实 Workers 至 IAP 链路、部署用户的镜像权限和隔离新栈。

**SBA-NA-01 · Codex（本地实现）**：NAccount 沿用已支持 pipeline 的固定 Windows 执行器；允许运维方按单仓单环境[选择全量制品](../ai-docs/validation.md)，保留预检、索引和签名前复核。其他目标不变，不重放任务。主线和现网基线叠加改动各通过定向 11 项，文档 6 项、示例及 13 页构建通过。Windows 全量单测 356 通过、114 失败、17 跳过（含 Linux 限定、文件校验和挂起后终止的 HTTP 夹具），云测 319 通过、25 失败（节点、凭据和日志等），Linux 以 PR 检查为准。下一步核对上线范围、原实例更新回执和独立验证，不能据此推断真实登录与邮件通过。

**VPS-02 · Codex（本地实现，默认关闭）**：管理员配置加密 SSH 连接，控制面主动推送受限 Compose 部署；从零创建 Gateway 与依赖，只管理平台自己创建的实例，不发现、导入或覆盖手工部署。见 [VPS 与 Compose](../ai-docs/vps.md)。本地 workerd 回环 SSH 已核对生成密钥和错误指纹拒绝；合成身份与模拟 Docker 覆盖写前持久化、冲突、更新、回滚与断线核对，Chrome 窄屏和四页回归、Gateway 配置渲染及 35 项部署打包测试、文档 6 项、示例与 13 页构建通过。Linux 合同容器缺 systemd-analyze，Windows 云测含 Linux 专属失败，完整结果查 PR。未发布控制面或连接生产。下一步另行评估 SSH 依赖与出站限制、确认 GHCR 权限和镜像摘要（本机匿名查询 403），获授权后在隔离 VPS 验证真实启动与业务链路。

**SBA-SUP-01 · Codex（本地实现）**：管理站和管理 API 可显式[替换未启动的升级](../ai-docs/management-api.md)，保留历史，从最近成功版本直接更新。workerd 合成验证覆盖并发恢复、迟到领取、重启与中断；Chrome 覆盖两种宽度、取消、确认和仅派发最终版本。Windows 全量云测 317 通过、25 失败（Linux 专属节点与日志及其后续断言），Linux 结果查 PR。未部署控制面或变更业务实例；上线后仍须按实例重新核对任务、最终提交和认证回执。

**SBA-EP-03 · Codex（私有核验器）**：限定 EasyProxy 的双目标核验和写后终态确认，保留实例、原运行、业务锁和版本证据边界，不接管其他应用、不重放部署。策略与核验器定向 11 项、文档 6 项、示例与 12 页构建通过。1.2.0 隔离试点收到认证回执和独验，六段计时齐备。1.2.1 跨任务确认与生产切换待独立实测；见 `docs/owned-service-deployment.md`。共享生命周期与校验文档同步供 AI 和 Pages 使用。

**VPS-01 · Codex（本地实现，默认关闭）**：已加入的 Linux 节点可按本地策略和固定镜像摘要主动领取单服务首次部署、条件更新和核验任务。Access 确认、节点 SQLite 邮箱与持久回执独立于原 probe/SBA。见 [VPS 与 Compose](../ai-docs/vps.md)。本地验证覆盖身份隔离、并发领取、撤回、防重放、故障阻断、Chrome 确认流程与四页回归。Gateway 两种生产模板已隔离渲染，执行器写路径使用模拟 Docker；未连接真实 VPS、拉取业务镜像、切换控制面或验证公网业务。下一步经授权后先在隔离节点核对原项目、卷、端口、摘要和备份，先核验再演练更新与回退。

**SBA-EP-01 · Codex（控制面与试点适配器）**：已按 `99d2832d` 分步切换兼容控制面与受保护 Linux 执行器；切换前后 7 个服务、182 个任务索引摘要相同。EasyProxy 保持 1.1.2；现场只读抽查 ECH 脚本与独立重建字节一致（3.025 秒，非部署）。新增独立制品发布器、单目标实查绑定配置、SDK 未确认写的固定诊断，GitHub、计划与 SDK 定向 30 项通过，两个 Worker dry-run 通过。详见 `docs/owned-service-deployment.md`。新增适配器及 SDK 扩展尚未上线。

**SBA-EP-02 · Codex（隔离试点）**：`09397ed` 控制面与执行器、独立私有桶、运维进程发布器和单目标实查已联通。EasyProxy 1.1.3 全量 294.081 秒，1.1.4/5 差异 271.844/322.250 秒（提交到认证回执，均另行独验成功）。1.1.6 原运行取消、未领许可，同任务重派；按 GitHub 终态起算 7 秒重派、372 秒完成、433 秒独验通过。未证明稳定加速或写后自动恢复。生产仍为 1.1.2。新增 `selected` 环境限制防止试点误阻旧应用，相关定向 40 项通过；下一步核对限定策略上线、凭据到期前决定续期或停用。详见 `docs/owned-service-deployment.md`。

**SBA-P2-01 复核 · Codex**：#195 首轮通用 `ubuntu-latest` 触发固定平台检查 `SBA_RUNNER_PREFLIGHT_FAILED`，改由两个固定执行器作业共享原生 SDK 夹具，不放宽生产校验。CodeQL 提示 `Potential file system race condition`，改用同一描述符限量读取，发布直接使用已验字节；路径替换回归及相关定向 39 过、6 项平台跳过，文档、示例与构建重验通过。

**SBA-P2-01/02 · Codex**：Node 22 应用 SDK、执行器与回执计时、管理站按项目统计。定向 184 过、5 项平台跳过，覆盖真实 Node 子进程、检查点确认丢失、恢复前缀、模块漂移与 workerd/R2；Chrome 服务修复、生命周期及四页 Neuro 回归，文档 6 项、示例和 12 页构建通过。见 `ai-docs/lifecycle.md`。未发布控制面、切换固定执行器或接入生产应用。下一步需另行授权后配置可信绑定与发布器，先用试点应用核对恢复和性能基线；合成结果不代表线上收益。

**SBA-P1-01/02/03 · Codex**：管理端显式启用精确标签预检调度；v3 模块制品索引、现场证据差异计划、Runner 领证前至多三路独立准备。定向 155 过、5 项平台跳过，另验连接执行、workerd/R2 上传冲突与现场漂移、Chrome 修复流程、文档 6 项、示例和 12 页构建。未开启线上绑定或发布真实制品。下一步：应用 SDK 与性能统计。

**SBA-P0-04/05 · Codex**：现场核对、执行器心跳、恢复计划、检查点续接和条件锁交接。定向 69 项通过，R2 条件冲突夹具、Chrome 键盘窄屏、共享文档、示例和站点构建通过。原 repair 不降级。业务核验依赖独立可信绑定，未绑定生产服务、切换执行器或操作真实锁。下一步：可信构建复用与差异执行。

**SBA-P0-03 · Codex**：v3 连接部署支持写前意图和完成分开确认；OIDC、原许可、任务/实例/动作、精确提交、计划和资源清单绑定，重启保留。合同和执行器 52 过、1 平台跳过，workerd 与执行器回归 54 过、1 平台跳过（部分重叠），收尾 4 项及 Chrome 窄屏、文档 6 项、示例和 12 页构建通过。未部署控制面、切执行器或改业务应用。下一步 P0-04/05：基于业务版本实查、原执行者结束证明和单独确认设计续接与锁条件交接；检查点不授权重放。见 `docs/execution-architecture.md`。

**SBA-P0-02 · Codex**：#191 合并后 main `6c51a9c` 全部 16 项通过。计划和首次提交按控制面策略校验受信工作流和目标提交的构建证明，准备恢复保留原摘要。见 `ai-docs/validation.md`。未自动触发外部工作流、改生产配置或验真云。

**SBA-P0-01 · Codex**：v3 认证回执支持串行阶段、写入影响和故障分类，旧 v3 入口补记耗时，服务详情显示诊断。#190 合并后 main `8ddb858` 全部 16 项通过，包括 Linux 合同和双平台执行器；Windows 直接尝试 Linux 全集不适用。未发布控制面、切执行器或接入真实应用。最终回执不是 Runner 中断前的持久检查点，不授权解锁或重放。

## 1. 产品范围

SpringBok 控制面运行在 Cloudflare Workers，当前聚焦部署，不以大运维面板为前置。

- **SBA 部署主链**：连接 GitHub/云账号 → 选择应用固定提交 → 配置目标、资源和公开字段
  → 审阅确认 → 固定 GitHub Actions 执行器运行应用 SBA → 收取认证回执。
  已有同实例更新、独立验证、隔离预升级、显式修复、受控清理及只读删除核对；支持条件
  以 [共享生命周期](../ai-docs/lifecycle.md) 和 [部署声明](../ai-docs/deployment.md) 为准。
- **外部服务器路线**：公网 VPS 优先使用[SSH 主动推送](../ai-docs/vps.md)，只管理平台创建的项目。可选节点出站路线保留目录、加入、分角色凭据、systemd 用户服务、心跳及有限指标上报。节点单服务容器部署另用 `scripts/node-vps.mjs`，不隐式升级已安装的控制节点；不等于裸机初始化、多服务器业务验收或完整监控产品。
- 应用负责构建、备份、迁移、发布和业务验证；平台认证、编排并记录，不推断应用数据结构。
  旧 fixture 的 gateway/forum/game/account ID 不是真实应用部署配置，不隐式重命名或复用。
- Gateway、Platform、AssetLibrary、独立 Rauthy、可选 Crow 只读查询的目标见
  [自有服务接入边界](owned-service-deployment.md)；Hook/Loom 是桌面访问方。
  某个 SBA 应用成功不证明这些独立接入已完成。

历史授权不是当前生产操作许可。开发任务、部署、购买、凭据开通与破坏性操作分别核对。
本轮只修改并验证仓库，不发布控制面、不安装节点、不操作业务数据，也不自动启动下文未完成工作。

## 2. 当前源码架构

- `cloud/worker.mjs` 分流管理站、机器 API、执行器和节点。管理站走 Access；[部署 key](../ai-docs/api.md) 与[管理 key](../ai-docs/management-api.md) 权限独立，均可永久授权。Access 机器委托有单独期限。
- `cloud/deployment-api.mjs` 分发服务操作，`cloud/connected-api.mjs` 对接持久任务与固定执行器，`src/sba/` 实现执行和回执合同。详见[执行架构](execution-architecture.md)。
- 连接部署不依赖节点或 Komodo。固定 policy 旧任务保留自己的状态和恢复条件，不自动迁移进连接部署。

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
| 管理鉴权与启用 | [私有管理](private-cloud-management.md)、[连接手测](deployment-connections-testing.md) |
| 执行器与可信传输 | [执行器](sba-runner.md)、[GitHub 传输](sba-github.md)、[固定任务控制](sba-cloud-control.md) |
| 服务发现、准备、导入、更新、修复与删除 | [服务生命周期](service-lifecycle.md)；字段与应用动作见共享参考 |
| 界面与请求预算 | [Neuro 规范](ui-design-system.md)、[请求效率](ui-request-efficiency.md)、[用量视图](resource-usage-views.md) |
| 节点路线 | [加入](node-enrollment.md)、[凭据](node-credentials.md)、[通道](node-channel.md)、[安装](node-installation.md)、[用户服务](node-user-service.md)、[指标](node-telemetry.md) |
| 安全与发布检查 | [安全质量基线](security-quality-baseline.md)、[报告规则](../.github/DEVELOPMENT_SECURITY.md)、[告警记录](security-remediation.md) |

协议事实以源码为准；新增字段同步共享参考及源码合同测试，不维护第二套历史字段表。
历史 M2/M6/M10 集成 JSON 与 fixture 回归仍有消费者，本轮不删除、覆盖或冒充当前验收。
Komodo 仍需独立评估，不捆绑上游实现或作未经审阅的许可结论。

## 4. 未完成与需重新核实的边界

下表不是自动开发队列，也不把旧计划中的“待办”当成今天仍然缺少代码。
接续时先查对应源码、PR 和实际实例；不得因删除过程文档把未验收事项改为已完成。

| 范围 | 接续边界 |
| --- | --- |
| 业务应用 | NAccount、EasyProxy、EasyEmail 等应用的历史发布、退役和删除记录仅适用于当时的实例。续接先核对应用仓库、实例与最新任务，再核对业务版本、登录或真实收发；不能按旧版本号重跑或把未知回执当作无副作用。 |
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
