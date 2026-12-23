# 管理站与机器访问

先按调用者选择入口，再检查对应业务开关。`cloud/worker.mjs` 优先截获 `/api/v1`，随后处理执行器和节点请求；管理站的静态文件与 `/api/admin` 由 `cloud/admin.mjs` 处理。鉴权失败不能切换身份重试。

| 调用者 | 地址与身份 | 权限边界 |
| --- | --- | --- |
| 浏览器管理员 | `ADMIN_ORIGIN`，Cloudflare Access 人类 JWT | 管理页和 `/api/admin`；仅允许配置的管理员 |
| 部署脚本 | `SBA_API_ORIGIN` 的 `/api/v1`，`sbk_` | 已有连接上的计划、提交、核对、验证以及未领取许可的 deploy/update 重派；不能写连接或继续准备 |
| 管理脚本 | 同一 API origin 的 `/api/v1/admin`，独立 `sbm_` | 管理站业务操作，不提供静态文件、浏览器身份或机器专属恢复 |
| Access 机器委托 | `ADMIN_ORIGIN`，已验签机器 JWT 和服务端批准 | `automationRoute` 按固定策略或指定实例限制路径，不是通用管理员 |

两类 key 都支持显式 `expiresAt: null` 的永久授权。仅在选择限时时，部署 key 最长 90 天，管理 key 最长 24 小时。撤销授权不取消已受理的任务。配置、会话、CSRF 和请求示例分别见[部署 API](../ai-docs/api.md)、[管理 API](../ai-docs/management-api.md)；[机器委托](../ai-docs/integration.md)另有期限，不继承永久授权。

## 浏览器身份与资源

- 仓库模板默认 `ENABLE_ADMIN=no`、`ADMIN_EMAILS=[]`。启用浏览器管理需要 `ENABLE_ADMIN=yes`、精确 HTTPS `ADMIN_ORIGIN`、团队 `ACCESS_ISSUER`、应用 `ACCESS_AUD`（64 位小写十六进制）和只含一个小写邮箱的 `ADMIN_EMAILS` JSON 数组。管理域的页面和 API 均应受 Access 保护。
- `cloud/access.mjs` 只信任经 RS256 验签的 `cf-access-jwt-assertion`，校验发行者、受众、类型、时间和主体。人类 JWT 最长 30 天，机器 JWT 与显式机器委托分别最长 24 小时。该上限不改变 Access 自身策略。Cookie、邮箱头、WARP 连接都不能单独证明身份。
- JWKS 仅取自固定团队的 `/cdn-cgi/access/certs`，不跟随重定向，限制 3 秒和 64 KiB。缓存最长 5 分钟，未知 kid 有 30 秒冷却；无有效密钥时拒绝访问。不能保证全局即时登出。
- `assets.run_worker_first` 让静态资产也经过 Worker。`/` 与 `/services` 映射到服务页，旧固定任务和目录在 `/history`。具体路由和操作见[手测指南](deployment-connections-testing.md)。`cloud/wrangler.jsonc` 是默认模板，不是线上配置或账单承诺。

## 写操作边界

管理请求的 owner 由服务端身份决定。POST 需要同源 JSON 与会话绑定的 CSRF；计划类操作还要核对确认摘要、期限及最新状态。不能将某一入口的签名交给另一入口。服务页会刷新活动任务状态，读失败或切页不代表写入回滚。

`/api/admin/state` 提供会话、开关和旧测试状态。`/api/admin/preview` 与 `/submit`（同一前缀）只处理固定 fixture-cycle；连接驱动的服务部署使用 `/api/admin/deployments/*`。`/node/poll`、`/node/report` 是独立测试协议，不能替代节点 v2 加入和角色凭据。管理员模式不再接受旧 `/control` 测试令牌入口。

上线前分别核实 Access 外围规则、未授权访问拒绝、正确身份访问、API 和 runner 域隔离、节点路径认证及各业务开关；不得用广泛 Bypass 代替配置。不要覆盖既有 DO、迁移、域名或密钥。控制面发布、真实登录与业务验收分别记录。

## 本地验证

在仓库根目录安装 `cloud`、`tests/cloud` 的锁定依赖后执行 `npm test --prefix tests/cloud`。`admin.test.mjs`、`admin-service-token.test.mjs`、`deployment-key.test.mjs` 与 `management-key.test.mjs` 使用本地 workerd 和合成身份，不能证明线上 Access 配置。浏览器回归见 `.github/workflows/demo-browser.yml`。
