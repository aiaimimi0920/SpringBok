# SpringBok

**从 GitHub 的一次提交，部署到指定的 Cloudflare 环境。** SpringBok 把选版本、配置资源、确认变更和核对结果放在同一条流程里。你可以在管理站操作，也可以把这条流程接入自己的发布脚本。

[开发者文档](https://aiaimimi0920.github.io/SpringBok/) · [最小示例](ai-docs/examples/minimal/) · [部署 API](ai-docs/api.md) · [管理 API](ai-docs/management-api.md) · [贡献指南](AGENTS.md)

## 先跑一个例子

拿到源码后，在仓库根目录用 **Node.js 22** 运行下面的命令。不用安装依赖，也不需要 GitHub 或 Cloudflare 凭据。

```sh
node pages/check-example.mjs
```

```json
{"application":"demo-service","manifest":3,"deployment":2,"execution":false}
```

这表示 SpringBok 能读懂 `demo-service` 的部署声明。`execution: false` 是预期结果：命令只校验文件和示例请求、回执，不会执行应用脚本或创建云资源。

打开示例的 [deployment.json](ai-docs/examples/minimal/.sba/deployment.json)。其中 `server.name` 使用模板 `{instance}-server`，所以实例名填 `demo` 时，Worker 名称就是 `demo-server`。`server.url` 没有模板，需要你提供 HTTPS 地址。这些字段决定了部署前要填写什么。

## 接入自己的应用

SpringBok 通过一组文件和一个可执行入口与应用交互，这套约定称为 **SBA**。文件放在**应用仓库**根目录的 `.sba/` 下：

| 文件 | 需要你决定的事 |
| --- | --- |
| [manifest.json](ai-docs/manifest.md) · v3 | 应用的标识和版本、运行环境、入口文件、各动作的超时和所需秘密名称。 |
| [deployment.json](ai-docs/deployment.md) · v2 | 使用哪个账号、部署到哪些目标、需要哪些资源和公开配置。 |
| [springbok.ps1](ai-docs/examples/minimal/.sba/springbok.ps1) · 示例入口 | 如何构建、备份、迁移、发布和验证。文件名由 `manifest.json` 的 `entrypoint` 指定。 |

1. 按[接入步骤](ai-docs/integration.md)梳理应用的资源与数据，参照示例编写两份声明。只提交秘密的**名称**，不要提交令牌或密码。
2. 实现 `deploy`、`update`、`verify`、`preview` 和 `destroy-preview`。入口读取 `RequestPath` 指向的请求，将[结构化回执](ai-docs/lifecycle.md)原子写入 `ResultPath`。打印一行“成功”不能代替回执。
3. 回到 SpringBok 仓库根目录，传入应用根目录（不是 `.sba/`）。例如，应用和 SpringBok 在同一父目录下：

```sh
node pages/check-example.mjs ../your-service
```

校验器检查声明版本、字段、两处秘密名称是否一致，以及入口是否为 `.sba/` 内的普通文件。它不检查业务逻辑。**示例入口故意返回 `EXAMPLE_NOT_IMPLEMENTED`**，直接复制不能部署。下一步是[在本地测试应用入口](ai-docs/validation.md)，包括更新时如何保留已有数据。

## 一次部署是怎么完成的？

```text
管理站或服务端脚本 → SpringBok Worker → 固定的 GitHub Actions 执行器
                         ↑                         │
                   保存任务与回执 ←──────── 运行指定提交的应用入口
```

在[已配置的管理站](docs/private-cloud-management.md)中，先在「设置」连接 GitHub 和云账号，按需在「资源」登记已有资源。然后在「服务」选择应用、提交和目标，检查计划后再确认。控制面用 SQLite Durable Objects 保存任务，负责权限检查、阻止冲突操作和签发一次性执行许可。应用代码负责真正的发布和业务验证。

例如，更新一个已有服务时，应用要报告备份和数据保留检查。即使 Actions 已经结束，也要按 `taskId` 查看原任务的回执：

- **`deployed-unverified`**：已部署，尚未确认业务可用。发起独立验证，不必再部署一遍。
- **`unknown`**：不能确定执行结果。先查询原任务；如果丢失的是派发响应，用 `reconcile` 查找原运行。不要新建任务盲目重试。

完整条件见[服务生命周期](docs/service-lifecycle.md)与[排错指南](ai-docs/validation.md)。

## 通过代码操作

| 我想做什么 | 入口 | 凭据 |
| --- | --- | --- |
| 用现有连接部署、更新、查询任务或验证 | [部署 API](ai-docs/api.md) · `/api/v1` | `sbk_` |
| 管理连接、资源、节点和服务，包括修复与清理 | [管理 API](ai-docs/management-api.md) · `/api/v1/admin` | `sbm_` |

两种 key 分别授权，绑定各自配置的 owner，都支持显式设置 `"expiresAt": null` 永久授权，也可轮换或撤销。永久 key 不会延长部署计划的两分钟确认窗口。只在受信任的服务端使用 key；浏览器管理站使用 Cloudflare Access。

第一次接入管理 API，可从 [Node.js 只读示例](ai-docs/management-api.md#只读示例)开始，先核对 owner 和服务索引，再实现写操作与确认流程。

## 开发 SpringBok

**改协议或文档**：从 [SBA 校验器](src/sba/contract.mjs) 和 [部署声明校验器](cloud/deployment-contract.mjs) 开始。运行以下测试无需安装 npm 依赖：

```sh
node --test pages/docs.test.mjs tests/sba-contract.test.mjs
```

[接入参考](ai-docs/README.md)同时供 AI 和[文档站](pages/README.md)使用。修改字段时同步更新共享参考、示例和测试。

**改管理站或 API**：从[前端](public/cloud-admin/)、[请求路由](cloud/worker.mjs)和[任务执行](cloud/connected-api.mjs)开始。用 Node.js 22.19.0 或更新的 22.x 版本，在仓库根目录安装两个子项目的锁定依赖，运行本地 Worker 测试：

```sh
npm ci --prefix cloud --ignore-scripts
npm ci --prefix tests/cloud --ignore-scripts
node --test tests/cloud/management-key.test.mjs tests/cloud/connected-execution.test.mjs
```

测试使用本地 workerd 和模拟身份，不需要生产账号。更多检查见[开发计划](docs/development-plan.md)和[安全基线](docs/security-quality-baseline.md)。报告漏洞请按[安全政策](SECURITY.md)操作。

### 外部服务器与历史集成

[节点安装](docs/node-installation.md)、心跳和[指标上报](docs/node-telemetry.md)是独立功能，不是上述部署流程的前置条件。旧演示中的 `gateway`、`forum`、`game`、`account` 是测试标识，不是真实服务配置。历史 Komodo 路线的生产接入与许可需独立评估；本仓库不 fork 或捆绑 Komodo。
