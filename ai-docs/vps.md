# 在已有 Linux VPS 上部署 Compose 服务

控制面仍运行在 Cloudflare Workers，业务容器运行在 VPS。节点主动通过 HTTPS 领取任务，控制面不登录主机。此功能默认关闭，不代表线上已启用。它与 [SBA 部署声明](deployment.md) 并列，不使用 GitHub Actions 执行应用入口，也不需要为 VPS 绑定 Cloudflare 业务资源。

## 适用范围

适用于已有受信部署目录、Docker Compose、持久数据和健康检查的单实例服务。每个目标对应一台已加入的节点、一个 Compose 项目和其中一个服务。操作者选择固定镜像摘要，不下发命令、环境变量、文件、镜像标签或登录材料。首次部署只创建指定服务，其他依赖需要事先启动。裸机初始化、源码构建、数据库迁移、反向代理、证书和业务验证仍由项目负责。

## 启用条件

1. 为控制面配置原有 Access 管理员身份、会话签名及 `REGISTRY`、`NODES` 绑定。启用 `ENABLE_ADMIN`、`ENABLE_CATALOG`、`ENABLE_NODE_MAILBOX`、`ENABLE_NODE_CREDENTIALS` 和 `ENABLE_VPS_DEPLOYMENTS`（值均为 `yes`）。新节点还需 `ENABLE_NODE_ENROLLMENT=yes`，从服务器目录完成加入，核对节点身份，保管独立的 `execute.json`。只有已加入且目录状态为 active 的节点可由所属管理员提交任务。
2. 保持管理页面和管理 API 受 Access 保护。节点的 `/node/v2/vps/execute/` 机器路径必须能直接到达 Worker，不能重定向到交互登录页。Worker 在节点事务内核对 Bearer、所有者、节点、加入记录和 execute 角色。observe、心跳、旧 probe、部署 key 和管理 key 均不能批准该操作。关闭旧 probe 通道并不关闭 VPS 通道。
3. 在节点上准备经审核的 SpringBok 源码、Node.js 22+、`/usr/bin/docker`、支持 `up --wait` 的 Compose 插件及本机 `/var/run/docker.sock`。使用独立受信账号；访问 Docker 套接字是主机级高权限，不向外暴露。原 v7 控制节点包不会自动安装或启动此执行器。保持系统时钟同步。

## 应用随包文件与本地策略

在应用部署目录放置 `springbok.vps.json`，下例为公开合同示意。`repository` 必须是含注册表域名的完整小写仓库名，不含标签、端口或摘要。`dependencies` 必须与服务的直接依赖完全一致，要求这些容器运行且健康。`environment` 只允许要求字符串 `true` 或 `false`；`privateVariables` 只列名称，渲染值去空白后至少 24 字符，这不能替代秘密强度检查。

```json
{
  "version": 1,
  "service": "api",
  "repository": "ghcr.io/example/app",
  "dependencies": ["db"],
  "environment": { "ADMIN_PUBLIC": "false" },
  "privateVariables": ["ADMIN_TOKEN"]
}
```

另在部署目录外保存节点私有策略。以下摘要仅为格式示例，必须替换为已独立验证来源、平台和兼容性的镜像摘要。项目名使用现有 Compose project，而不是随意新建的显示名。更新时把原摘要和新摘要都加入列表，最多 8 个不同摘要。

```json
{
  "directory": "/srv/example/deploy",
  "project": "example",
  "composeFile": "docker-compose.yml",
  "digests": ["sha256:1111111111111111111111111111111111111111111111111111111111111111"]
}
```

`directory` 是实际绝对目录；`composeFile` 仅允许 `docker-compose.yml` 或 `docker-compose.local.yml`。服务需配置健康检查，发布端口必须明确绑定回环地址和固定端口；不接受特权容器、构建、network_mode 或匿名卷。使用原有具名卷或绑定目录。Compose 模板、引用文件、`.env` 和本地 Docker 配置都是受信输入，限管理员维护，禁止并发编辑或并行运维。公开配置指纹覆盖描述文件、Compose 文件名与模板字节，不含 `.env`、实际目录或凭据。修改本地秘密前先暂停执行并核对队列，不要把秘密写入模板。

Gateway 使用其 `deploy/springbok.vps.json` 和原生产 Compose 变体。保持 PostgreSQL 与 Redis 健康，核对 `/data` 挂载、回环端口、关闭远程控制台和非默认管理令牌。先按 Gateway 的 `deploy/vps-nginx.md` 检查备份与代理，不能把它替换为历史 fixture 的 gateway ID。

## 领取与操作

策略和角色文件归运行账号，权限 `0600`；每个节点使用单独的持久 `0700` 状态目录，不与 probe 共用。以下命令执行一次出站轮询，可能领取并执行已确认的任务。仅在授权后运行；需要持续运行时用本机定时器串行调用，例如上次退出后 30 秒再运行。多个项目轮流传不同策略，同一节点共用同一个 VPS 状态目录，禁止并行。

```sh
node scripts/node-vps.mjs --credential /etc/springbok/execute.json --expected-origin https://control.example.org --state /var/lib/springbok/vps --policy /etc/springbok/example.json
```

在“服务 → VPS 部署”进入服务器目录，在对应服务器展开“VPS 部署”。节点最近 5 分钟内公布的目标才可选。选项目、操作和摘要，核对服务器、完整镜像与配置指纹后确认；预览有效 2 分钟。刷新 VPS 核对原请求编号和回执。

| 操作 | 条件和结果 |
| --- | --- |
| 核验镜像 `verify` | 不拉取或启动，核对当前服务的镜像、挂载、端口、依赖与 Docker 健康状态 |
| 首次部署 `deploy` | 目标服务无任何现存容器，依赖已健康 |
| 更新镜像 `update` | 当前镜像必须匹配指定原摘要，新旧摘要不同；挂载与发布端口须与原配置一致 |

写入时先拉取固定摘要，再核对策略、渲染配置及容器状态，使用临时镜像覆盖和 `up --no-deps --no-build --pull never --wait` 仅启动指定服务。不会修改 `.env` 或持久写入镜像覆盖。后续手工运行 Compose 仍要显式指定正确摘要，以免回到模板标签。更新可能短暂中断；不会自动执行数据库回退或镜像回滚。需要回退时，先确认数据兼容，再将原摘要作为新目标提交条件更新。

## 回执与故障

管理端使用 `/api/admin/nodes/{nodeId}/vps` 读取，`preview`、`submit`、`cancel` 子路径写入需同源与 CSRF。节点使用 `/node/v2/vps/execute/{ownerId}/{nodeId}/{enrollmentId}/poll` 和 `report`。节点 SQLite 邮箱保存最多 8 个目标和 100 条任务记录，不自动淘汰历史。单节点同时仅一个任务，排队 5 分钟后失效，只有排队中能撤回。关闭开关不会中止已领取的进程。

- `healthy` 是节点报告的容器健康与摘要匹配，不证明公网、身份验证、上游或迁移成功。`rejected` 表示未进入容器变更或只读核验未通过，可能已拉取镜像。
- 领取只交付一次。15 分钟未确认、启动后失败、或本机只存有开始记录而没有结果时进入 `unknown`，阻止该节点继续部署。保留原任务、锁和日志，人工核对实际状态；本版没有自动解锁、强制重派或跨节点故障转移。不得通过删除日志绕过保护。
- 网络中断时先刷新原任务；节点重开只补报持久化回执，不重复执行。退出码 1 表示步骤未确认，2 表示拒绝或未知。若进程异常终止遗留独占锁，需先人工查明进程和容器状态。

## 本地验证

`node --test tests/vps-compose.test.mjs tests/vps-bridge.test.mjs` 检查执行边界与 Linux 日志，`node --test tests/cloud/vps.test.mjs` 检查本地 Worker 与 SQLite，`node tests/browser/vps.mjs` 检查确认与撤回。将 `GATEWAY_DEPLOY_DIR` 指向 Gateway 的 `deploy` 目录，再运行 `node --test tests/vps-gateway.test.mjs`，可隔离渲染两套 Compose 模板；不读取生产 `.env`，不启动容器。合成测试不能替代真实 VPS 验收。
