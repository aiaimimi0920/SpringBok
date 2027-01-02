# 在已有 Linux VPS 上部署 Compose 服务

控制面运行在 Cloudflare Workers，容器运行在 VPS。控制面可主动发起 SSH 推送（公网直连或 Google Cloud IAP），无需 VPS 轮询；另有独立的节点出站通道。SSH 推送与节点通道分别开关，默认关闭，不代表线上已启用。它们与 [SBA 部署声明](deployment.md) 并列，不使用 GitHub Actions 传递私钥，不要求 Cloudflare 业务资源。

## SSH 推送：从零部署

只管理 SpringBok 创建的项目。不扫描、导入、接管或覆盖已有服务。服务器已有手动部署时，应使用不同项目和空闲回环端口；旧服务、数据迁移、代理切流及下线均由管理员另外安排。不要把旧项目改名或复制标记冒充新实例。

1. 在有 `CONNECTIONS` SQLite Durable Object 的控制面启用 `ENABLE_ADMIN=yes`、`ENABLE_CONNECTIONS=yes`、`ENABLE_SSH_PUSH=yes`，按原连接保险库要求绑定 `CONNECTIONS_ENCRYPTION_KEY`。管理站 SSH 推送不需要节点加入、轮询、SBA 执行器或 GitHub token。只有 Access 管理员可以配置连接。需要无浏览器自动化时，按[部署 key 合同](api.md)显式配置 `sshTargets` 并使用 `/api/v1/ssh/services`，管理 key 和机器委托不授权 SSH。
2. Linux 主机需 `/usr/bin/python3`（3.9+）、`/usr/bin/docker`、本地 Docker 套接字和 Compose 2.20+。使用独立非 root 账号，主目录可写，镜像仓库权限由主机维护。Docker 套接字接近主机管理员权限，不能把应用或普通用户视为可信部署人。
3. 在“连接设置 → VPS / SSH 连接”选通道。公网直连填不经 Cloudflare 反向代理的主机名或公网 IPv4、端口；Google Cloud IAP 按下节填写目标。两者都要填部署用户及独立核实的 SSH 主机 `SHA256:` 指纹。生成专用 Ed25519 密钥后，仅将显示的公钥加入该账号并验证；也可导入专用私钥文件和可选口令。建议限制转发和 PTY。主机密钥不匹配时停止，不接受首次连接自动信任。轮换须在同一目标验证新凭据，失败不覆盖旧凭据。停用不撤销服务器公钥。密钥和口令只在控制面加密托管，不回显、不写日志或应用文件。
4. 在“服务 → VPS / SSH 部署 → 新建 VPS 服务”选择目标、应用、新项目名（`sb-` 加小写字母开头的 1–31 位小写字母、数字或连字符）、回环端口（1024–65535）和已独立核对来源、架构与兼容性的 `sha256:` 镜像摘要。Gateway 也可选择稳定版。预览只做检查；两分钟内确认，确认绑定登录会话、连接版本、任务、配置和实例历史。任务排队时可以撤回；刷新 SSH 查看回执。
5. 只在有健康回执的原实例上核验、重启、更新或明确选择历史成功摘要回滚。执行前核对目录标记、文件摘要、容器 ID、标签、端口、健康及原镜像。手工改动、丢失标记或依赖不健康时停止。镜像回滚不回滚数据；先备份并检查迁移兼容性。容器健康不等于业务验收。

### Google Cloud IAP

适用于只允许 IAP 转发 SSH 的 Compute Engine 虚拟机。不需要公网 SSH 或在主机安装 SpringBok 代理。管理员先按 [IAP TCP 转发文档](https://cloud.google.com/iap/docs/using-tcp-forwarding) 准备目标防火墙与专用服务账号，限制 `roles/iap.tunnelResourceAccessor` 到目标虚拟机和 `destination.port == 22`，不要授予项目管理权。IAP 只提供网络通道；主机仍需允许部署用户使用该 SSH 公钥登录。SpringBok 不配置 IAM、OS Login 或防火墙。

选择 Google Cloud IAP，填写项目 ID、可用区（如 `us-central1-a`）、虚拟机名称，固定 `nic0:22`。选择专用服务账号的 `service_account` JSON（默认 Google 域、RSA PKCS#8，2048–4096 位，文件最多 8 KiB），不要使用个人 gcloud 登录缓存。若组织禁止服务账号密钥，请勿绕过策略。控制面只加密保存签名所需字段与 SSH 凭据，绑定管理员、连接、目标、用户和指纹；每次连接临时换取访问令牌，不把 Google 身份传给主机。轮换凭据时可单独选择服务账号 JSON、SSH 私钥或同时选择两者。仅更换服务账号保留 SSH 公钥；旧密钥与权限需在 Google 侧另行撤销。

该通道使用 IAP v4 WebSocket 协议，依赖 Workers 出站升级和 Google 端协议兼容。若隧道在升级后以 `4021 invalid origin` 关闭，检查发往 Google 隧道的 `Origin: bot:iap-tunneler`，不要修改管理站点 Origin 或扩大 IAM 权限。认证、协商或主机指纹失败不回退公网，隧道断开不自动续连或重放命令。开发回环只模拟 IAP，不证明实际租户或线上网络可用。

### 镜像缓存与私有仓库

首次部署、更新和回滚按完整 `仓库@sha256:摘要` 检查 Docker 本地镜像，确认 `RepoDigests` 和 Docker 服务端的 Linux OS/架构匹配后直接使用，不联系镜像仓库。首次部署也检查依赖。找不到时只拉取该固定引用并重新核验；摘要、架构不符或拉取失败时不创建项目目录、不执行 Compose。不会退回版本标签或 `latest`。预览不拉取镜像，也不保证执行时仓库可读。

私有 GHCR 镜像未命中缓存时，部署用户需预先配置仅能读取目标包的 Docker 凭据。其他用户曾登录不代表该用户有权限。SpringBok 不收取仓库令牌，不执行 `docker login`，也不拷贝其他账号的 Docker 配置。缓存只复用镜像，不复用旧容器、目录或数据卷。

### Gateway 稳定版选择

在新建 Gateway 或“管理实例 → 更新镜像”中点“检查版本”。控制面读取固定 Gateway 仓库 GitHub Releases 返回的前 20 条记录，只列出已发布、非预发布、版本号形如 `V1.2.3` 且目标为完整提交 SHA 的版本，按三段数字降序排列。“近期最高稳定版”只针对该列表，不保证镜像已发布、可读取或兼容。已有实例还要通过 SSH 核对原容器和镜像 ID，版本与提交标签都匹配列表时才标注当前版本。无法识别不表示需要升级。

管理站和 Deployment API 共用这条读取路径。配置了 Worker secret `SBA_GITHUB_TOKEN` 时，控制面用它向 `api.github.com` 查询固定 Gateway 仓库的发布列表和标签提交，这两项只需仓库内容读取权限。请求不跟随重定向，认证失败时停止。未配置时仍可匿名查询公开数据，受出口 IP 共享额度限制。调用方无需提供 GitHub 凭据，控制面也不会把它传到 VPS。

选择版本后点“预览 SSH 部署”。控制面重新检查 Release，并把完整的 `refs/tags/<版本>` 解析到提交，与所选提交核对。即使 VPS 已有镜像，也必须通过这一步。

VPS 先检查精确版本标签。若本地没有该标签（例如只按摘要预取过镜像），改用 OCI 版本和提交标签筛选本地镜像。仅接受目标仓库唯一的摘要与镜像 ID 组合，并按完整摘要重新检查镜像 ID、仓库引用、架构、版本和提交。没有唯一候选时不猜测，仍需部署账号有读包权限，且 Docker Buildx 的 `imagetools inspect` 能返回顶层摘要和目标平台镜像配置。预览不拉取镜像层、不创建标签。标签一致性不等同于签名认证。

预览返回 `RELEASE_CHECK_FAILED` 时先核对 GitHub 限流、发布列表和标签指向；`REGISTRY_INSPECT_FAILED` 表示 Buildx 未能读取仓库元数据，不一定是权限问题。`IMAGE_CHECK_FAILED` 表示镜像信息未通过检查，`ARCH_MISMATCH` 表示平台不匹配。失败不会签发确认；可在独立核实后手填摘要，不自动降级。

核对预览里的版本、构建提交、完整镜像摘要、目标和当前镜像后再确认。任务只部署确认的摘要，执行时再核对镜像标签，不解析移动标签，也不把 Release 压缩包的校验值当镜像摘要。已成功的版本按实例与摘要保留，后续核验、重启和回滚不依赖 GitHub。回滚仍限该实例历史健康镜像，不恢复数据库或密钥。版本选择不更改首装模板与依赖，升级前仍需核实迁移要求。

### Gateway 首次启动

`gateway-standalone` 使用 Gateway 的 `deploy/springbok.ssh.json` 审核快照。控制面从固定公开提交读取生产具名卷 Compose 和完整的 12 个初始化 SQL 文件，要求各文件直接返回 HTTP `200`，不跟随重定向；再按清单顺序对每个相对路径、零字节、LF 规范化内容、零字节的拼接验证 SHA-256。模板或依赖变化需要同步审阅两个仓库，不加载用户提供的 Compose、SQL 或远程命令。预览使用的应用镜像摘要与初始化模板提交是不同的标识。

确认时输入独立生成并妥善保管的管理令牌和 API 密钥，各 32–128 位字母、数字、短横线或下划线。仅排队时加密暂存，执行时经 SSH 标准输入传递。主机另生成数据库密码和 API 签名秘密，保留在 `~/.springbok-<项目名>/.env`（0600）。新建独立网络和具名卷，启用固定摘要的 PostgreSQL、Redis 和 Gateway。仅发布至 `127.0.0.1`，关闭远程控制台。普通镜像更新只更新 Gateway，不自动执行数据库迁移或修改 Nginx。另按 Gateway `deploy/vps-nginx.md` 验收鉴权、流式与续接。不要在该目录用裸 Compose 命令覆盖镜像或标签。

### Gateway 对象存储持久化

Gateway 新安装固定使用本地对象存储 `/data/objects`（位于独立具名数据卷）。
已部署的 Gateway 可在“管理实例 → 配置公网基础地址”（`set-public-base-url`）输入实际公网 HTTPS 源地址（例如 `https://gateway.example.com`，不得带路径、端口、查询或凭据）；该地址作为已确认计划的一部分，只写入 `GATEWAY_PUBLIC_BASE_URL`，仅重建 Gateway，保留既有镜像、签名秘密、数据卷、PostgreSQL/Redis 和 Nginx。以容器内部管理 readiness 的公网地址及整体就绪检查和既有 API 鉴权成功作为验收。

旧受管 Gateway 可在“管理实例 → 持久化对象存储”（`persist-objects`）显式修复，
只允许原实例、原镜像，不接受用户提供的环境变量、路径、秘密或额外命令。
先停止该实例的业务流量和自动后台写入，并确保旧容器默认目录没有未迁出的对象；
若仍有文件、路径或挂载不匹配、文件超出核验上限（4096 个、64 MiB）、或含符号链接，则拒绝。
该操作不会从旧容器复制对象、删除数据或迁入其他实例。
成功时仅更新受管环境与完整性清单、重建 Gateway，验证原数据卷文件摘要、已有静态密钥鉴权、
依赖容器和健康回执；不会更换密钥、数据库或 Nginx。失败或回执未知不得自动重放。
随后常规更新、重启和镜像回滚使用同一受管环境。真实模型调用与外部流量切换单独验收。

### Gateway 请求体上限

未附带受管 Nginx 声明的 SSH 镜像更新和回滚仅对 Gateway 执行 `--no-deps`，核对原 PostgreSQL、Redis 容器身份、`/data` 具名卷、部署文件及运行配置，不写 Nginx。保留现场自定义值，切勿用示例覆盖生产。若已批准单 IP 并发 200、每分钟 2000 请求、burst 333，另由运维在变更前后比对生效的限流区、各 location 的请求体上限和请求头白名单，再验证 HTTP、SSE 和 WebSocket。部署 key 不读代理文件，容器健康无法证明公网代理或数据库迁移已验收。

在“管理实例 → 配置请求体上限”选择 128 MiB，恢复默认时选择 50 MiB。操作 `set-request-body-limits` 只接受整数 `responsesMiB` 为 `50` 或 `128`，仅用于已将对象持久化到 `/data/objects` 的受管 `gateway-standalone` 原实例。未设置时按 50 MiB 处理；拒绝重复设置、非受管组合和容器与配置不一致的情况。

确认后将 `GATEWAY_MAX_REQUEST_BODY_BYTES` 和 `GATEWAY_MAX_BODY_RESPONSES` 同步设为所选字节数，`GATEWAY_MAX_BODY_CHAT_COMPLETIONS` 固定为 `52428800`。仅按原镜像重建 Gateway，可能短暂中断。验证环境、原数据卷、依赖容器和现有 API 鉴权；没有模型调用。`unknown` 时核对原任务，不重复提交。回滚镜像不恢复上限。

此操作不修改 Nginx。反向代理需要分别核对 `/v1/responses` 和 `/v1/responses/compact` 的请求体限制；建议只调整这两个精确路径。较大请求会增加并发内存和代理临时磁盘用量，不会增加模型上下文窗口。上线后用无密钥合成请求分别验证两个路径的边界和鉴权。

### 受管 Nginx 站点

管理员在已有 SSH Compose 健康实例上一次性登记。此后，持有该目标授权的普通部署 key 可按[部署 API](api.md)单独切换片段或连同镜像更新。支持原直连和 IAP 连接，客户端不接触 SSH 私钥、Google 凭据、主机路径或 Nginx 全文。此功能不改变出站节点执行器。首个模板只服务于两个固定的 Responses 路径。

1. 备份并审阅实际生效的站点和 include 关系。保留证书、认证、请求头白名单、SSE、WebSocket、超时、限流、数据卷和数据库。不要覆盖为仓库默认站点。Gateway 须已完成对象持久化和 128 MiB 容器配置。确认同一站点按单 IP 限并发 200、每分钟 2000 请求、burst 333，两个精确 location 各有 `client_max_body_size 128m;`、回环上游、显式 `proxy_pass_request_headers off;`、Authorization、`proxy_buffering off;` 和读写超时。可沿用单层绝对路径头部 include。检查代理头指令的继承关系，确保两个 location 已有自己的白名单，且没有重复设置 Content-Encoding。helper 只做固定布局检查和摘要比对，管理员须核实指令归属、继承和实际转发行为。
2. 在 Linux 主机以 root 安装本版本的 `src/vps/springbok-nginx.py` 到 `/usr/local/sbin/springbok-nginx`，属主 root、模式 0755。使用 `/usr/bin/python3`、`/usr/sbin/nginx` 的默认配置和主进程、`/usr/bin/unshare`、`mount`、`/usr/bin/sudo`。要求私有挂载命名空间和 bind mount 可用。目录 `/etc/nginx/springbok` 设为 root 0700，文件 0600，不使用链接、通配 include 或非 root 可写目录。所有配置写入者与 reload 操作都须配合该目录的排他 `flock`。用 `visudo` 仅授权无参数调用，例如 `deploy ALL=(root) NOPASSWD: /usr/local/sbin/springbok-nginx ""`。不要授予部署 key 交互登录。现有 Docker 管理账号仍须视为高权限主机身份。
3. 以下示例使用站点别名 `edge`。创建 `/etc/nginx/springbok/edge.inc`，内容为 `set $springbok_revision v1;` 后跟一个 LF。只在现有 `location = /v1/responses` 和 `location = /v1/responses/compact` 内各新增一行 `include /etc/nginx/springbok/edge.inc;`。保留原方法与会话守卫。另在 http 内加入一个仅监听本机 Unix socket 的版本探针，不能放到公网端口。

```nginx
server {
    listen unix:/run/springbok-edge.sock;
    location = / {
        include /etc/nginx/springbok/edge.inc;
        return 200 $springbok_revision;
    }
}
```

4. 管理员先在受控变更窗口核对 `nginx -t`、平滑重载与原服务可用性，再以 root 运行 `/usr/local/sbin/springbok-nginx --baseline edge`，保留返回的 `baseline`。它覆盖 `nginx -T` 输出中除本片段内容外的配置图。其他站点变化也可能要求重新审阅、重算并同步登记，不能自动采纳漂移。root 在 `/etc/nginx/springbok/edge.json` 按下例填写经核实的连接、实例、项目、应用、回环端口和摘要。`instance` 对应 `instanceId`。`versions` 限 `[1]`、`[2]` 或 `[1,2]`，决定能切换到哪个版本。

```json
{"target":{"connection":"00000000-0000-4000-8000-000000000001","project":"sb-edge","instance":"00000000-0000-4000-8000-000000000002","app":"gateway-standalone","port":4200},"baseline":"sha256:1111111111111111111111111111111111111111111111111111111111111111","versions":[1,2]}
```

5. Access 管理员用自己的同源会话和 CSRF 调用 `POST /api/admin/ssh/nginx-binding`。请求为 `{instanceId,previousTaskId,revision,site,baseline,versions}`，使用最新健康父任务，首次 `revision: null`，`site: "edge"`，摘要和版本范围与主机策略一致。别名匹配 `^[a-z][a-z0-9-]{0,30}$`。同一连接的站点只能绑定一个实例。读取 `GET /api/admin/ssh` 的 `instances[].nginxBinding` 获得当前修订 UUID。变更须回传该值，撤销时将 `site`、`baseline`、`versions` 同时设为 `null`。重新登记使旧预览失效，不撤回已经派发的操作。

模板 1 只设置版本标记。模板 2 把标记改为 `v2`，只追加 `proxy_set_header Content-Encoding $http_content_encoding;` 和 LF。模板不能下发任意指令。切换前校验当前片段和活动代际，在私有命名空间对候选执行 `nginx -t`，复核旧摘要，再同目录原子替换、平滑 reload，重新连接本机探针检查代际。锁保持到应用核验完成。联合更新先检查镜像，再切换代理并仅重建应用，要求新旧应用能兼容切换窗口。失败时仅在片段仍为本次候选时恢复旧值，并核对运行版本和原容器健康。若应用已经切换、无法证明原状态或遭遇第三方改动，保留 `unknown`，不得盲目回退应用或覆盖现场。验收还须从实际入口分别测试普通 JSON、Zstd、compact、流式首帧与结束帧、WebSocket、鉴权拒绝和非白名单头隔离。

### Gateway API 鉴权与密钥轮换

在“服务 → VPS / SSH 部署 → 管理实例”选择操作。只适用于有健康回执的 `gateway-standalone` 原实例，不能同时改端口、镜像或连接。预览不读回密钥、不调用业务接口。确认后由 VPS 在核实过的 Gateway 容器内访问固定的 `127.0.0.1:4200/v1/models`，不跟随重定向，不返回模型列表。

- **核验 API 鉴权**（`verify-api`）：不重启、不改配置。核对运行中的静态密钥与受管 `.env` 一致，要求匿名和随机无效密钥请求均返回 `401`、当前密钥返回 `200`。普通“核验”仍仅检查部署状态。
- **轮换 API 密钥**（`rotate-api`）：先独立生成并安全备份新密钥，安排客户端切换窗口。确认时重复输入同一新值，格式同首装，不得复用当前密钥或其他环境秘密。只在确认提交时发送 `credentials.apiKey`，排队时加密暂存；不在预览、命令参数或任务记录中展示明文。先核验原鉴权，再替换受管 `.env` 内的 `GATEWAY_API_KEY` 并更新文件校验清单，仅重建 Gateway，可能短暂中断。保持镜像、依赖容器、管理令牌、数据库密码和签名秘密不变。只有新容器健康、新密钥返回 `200`、匿名及原密钥均返回 `401` 才能确认成功。

这两项的 `healthy` 表示对应任务执行时通过了上述检查，不代表上游可用、已配置模型或公网已切换。轮换不影响另行签发的业务凭据，不会更新外部客户端或本地备份，回滚镜像也不会还原密钥。写前检查失败不改配置；写入中断或换钥后鉴权异常时，文件与运行容器可能不一致，保留 `unknown`。核对原任务只复核原完成记录、配置摘要、容器和当前鉴权，不重新换钥；无完成记录时由管理员保留新旧密钥并排查现场。

### 其他单容器项目

控制面可配置 `VPS_HTTP_APPS` 为 JSON 数组，最多 20 项。每项声明唯一 ID、带注册表的镜像仓库，以及固定容器端口或批准的公开 GitHub 仓库，二选一。镜像必须自带 Docker 健康检查，不支持自定义启动命令、卷、额外环境变量或依赖。此入口仅适合无状态 HTTP 服务。

```json
[{"id":"demo-api","repository":"ghcr.io/example/api","containerPort":8080}]
```

### 仓库声明 `.sba/vps.json`

若希望由业务仓库维护镜像摘要和容器端口，管理员改用以下登记方式（新应用，不替换既有实例的配置）：

```json
[{"id":"demo-api","repository":"ghcr.io/example/api","source":"Example/Api"}]
```

在该公开仓库提交 `.sba/vps.json`。版本 1 只允许以下五个字段，UTF-8 无 BOM，最大 4096 字节，键不可重复，不使用转义或指数写法。ID 和仓库须与登记完全一致；容器端口为 1–65535 整数；将示例摘要替换为经核实的实际镜像 SHA-256。

```json
{
  "schemaVersion": 1,
  "id": "demo-api",
  "repository": "ghcr.io/example/api",
  "containerPort": 8080,
  "image": "sha256:1111111111111111111111111111111111111111111111111111111111111111"
}
```

首次部署或更新输入经审阅的完整 40 位小写提交 SHA，不填分支、标签或镜像摘要。预览匿名读取固定提交，不跟随重定向。核对来源、提交、声明文件摘要、镜像和端口后确认；执行前再次读取，字节变化或不可用即停止。更新不允许更换容器端口。核验、重启、回滚使用原实例和健康历史，不依赖仓库在线。这个文件不授权新目标，不执行仓库的 Compose，也不证明镜像由该提交构建。Gateway 保留独立审核流程。

已绑定站点的 HTTP 应用可在联合更新时使用版本 2。将上例 `schemaVersion` 改为 `2`，另加 `"imageCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"` 和 `"nginx":{"version":2,"contentEncoding":true}` 两个顶层字段。`imageCommit` 是目标镜像 OCI revision，顶层 API `commit` 是声明所在的 Git 提交，两者分别校验。API 还须附带相同的模板、镜像提交和查询得到的旧片段 hash。首装先用版本 1，再由管理员登记。Gateway 使用固定配置档和部署 API 声明，不读取 HTTP 应用清单。

### 推送失败与验证

同一管理员一次执行一个推送。SSH 使用独立的按管理员分隔的定时器，不占用 SBA 队列的闹钟；定时器只保存所有者标识，任务和凭据仍在原连接保险库。定时器未能及时登记时不接受新任务。提交响应丢失时，先按原任务编号刷新核对。

控制面先在 SQLite 记录写入意图，再单次派发。远端 Python 用 `~/.springbok-job-<任务编号>` 独占登记计划摘要，脱离 SSH 会话执行；该目录只保存摘要和结果，不另存启动凭据。`executing` 包含等待回执。即使派发响应丢失，独立闹钟也只会重新连接读取原任务，通常每 15 秒一次；健康回执还要与完成文件和当前容器核对。重启主机或系统在登出时终止进程仍可能中断任务，不承诺断点续跑。

自提交约 15 分钟仍无可信结果、回执异常或写入未确认时保留 `unknown`，阻止该项目继续写入。可手动选择“核对原任务”，只接受原任务的完成文件和匹配的现场状态，绝不重新部署。只在确认写入前失败时才显示未执行，镜像缓存可能已经下载。禁用入口不是撤销已开始的写入。

故障码仅标识已知阶段，例如 `SSH_CONNECT_FAILED`、`PORT_BIND_FAILED`、`ENV_CHECKSUM_DRIFT`、`ARCH_MISMATCH`、`IMAGE_PULL_FAILED`。不返回命令原文、环境或 stderr；拉取失败不等于密码错误。

仅当不带受管 Nginx 的首装、更新或镜像回滚收到了与任务绑定的 `COMPOSE_EXIT`（命令已非零退出）或 `POSTCHECK_FAILED`（完成后核验失败），登录管理员才能选择“核实原状并终止”。`POST /api/admin/ssh/abort` 绑定 `taskId` 与当前连接 `revision`，要求同源和 CSRF。远端与部署共用互斥锁，不能有该任务的完成文件。首装须已无项目目录、容器、网络或卷，且端口可绑定；已有实例必须保留开始标记，原健康回执、容器 ID、镜像、配置和现场一致。复核通过才记 `aborted` 并解除阻止。此操作不清理、不恢复数据，也不证明业务成功。断线、超时、旧任务缺证、换钥、现场漂移或残留均不得据此解锁。

锁定的 SSH 客户端 `@workeryard/undershell` 仍为实验版本；生产启用前需另行评估依赖、主机密钥算法、Worker 限额、出站连通性和备份恢复。开发验证：`node --test tests/cloud/vps.test.mjs tests/ssh-iap.test.mjs tests/ssh-remote.test.mjs`、`node tests/browser/vps.mjs`。可选 `node tests/cloud/ssh-loopback.mjs` 需要本地 Python 和 Paramiko，覆盖直连与模拟 IAP 的回环 SSH；`GATEWAY_DEPLOY_DIR` 指向受信 Gateway 的 `deploy` 可核对跨仓文件并隔离渲染。模拟 Docker 和合成身份不证明生产部署成功。

## 可选：节点主动领取

以下内容仅适用于旧的出站通道。该客户端依赖本机预先准备的目录和策略，不负责 SSH 推送实例，两个通道不得指向同一项目。

### 适用范围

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

管理端使用 `/api/admin/nodes/{nodeId}/vps` 读取，`preview`、`submit`、`cancel`、`authorize-abort` 子路径写入需管理员同源会话与 CSRF。节点使用 `/node/v2/vps/execute/{ownerId}/{nodeId}/{enrollmentId}/poll`、`report` 和 `resolution`。单节点同时仅一个任务，排队 5 分钟后失效，只有排队中能撤回。关闭开关不会中止已领取的进程。

节点 SQLite 邮箱保存最多 8 个目标。任务列表达到 100 条时，下次有效提交会在同一事务内归档最早 50 条终态记录；旧请求编号仍参与幂等核对。Linux 节点本地日志达到 300 个事件且没有待确认或未知任务时，按完整任务归档到同目录 `vps-<requestId>.json`，保留约 150 个近期事件、摘要链锚点和版本高水位。归档不是删除，存储仍随使用增长。备份和恢复须包含整个日志目录。先升级控制面，再升级节点；旧回执仍可读取，旧节点不能读取新归档格式。

- `healthy` 是节点报告的容器健康与摘要匹配，不证明公网、身份验证、上游或迁移成功。`rejected` 表示未进入容器变更或只读核验未通过，可能已拉取镜像。
- 领取只交付一次。15 分钟未确认、启动后失败、或本机只存有开始记录而没有结果时进入 `unknown`，阻止该节点继续部署。保留原任务、锁和日志，人工核对实际状态；本版没有自动解锁、强制重派或跨节点故障转移。不得通过删除日志绕过保护。
- 仅当写入回执含 `COMPOSE_EXIT` 或 `POSTCHECK_FAILED`，管理员可以对最新请求的 `requestId`、`revision` 授权两分钟内核实原状。原节点以 execute 凭据、请求编号与 `planDigest` 领取核实版本；在独占锁内重读策略、配置和依赖，确认首次部署的服务容器不存在，或更新前的镜像、健康、挂载与端口匹配，再回传版本。控制面保留原回执，记为 `aborted`；节点收到确认才解除本地阻止。超时、无结果、证据不足或 `COMPOSE_UNCONFIRMED` 不放行。
- 网络中断时先刷新原任务；节点重开只补报持久化回执或核对收尾，不重复部署。退出码 1 表示步骤未确认，2 表示拒绝、未知或核实终止。若进程异常终止遗留独占锁，需先人工查明进程和容器状态。

## 本地验证

`node --test tests/vps-compose.test.mjs tests/vps-bridge.test.mjs` 检查执行边界与 Linux 日志，`node --test tests/cloud/vps.test.mjs` 检查本地 Worker 与 SQLite，`node tests/browser/vps.mjs` 检查确认与撤回。将 `GATEWAY_DEPLOY_DIR` 指向 Gateway 的 `deploy` 目录，再运行 `node --test tests/vps-gateway.test.mjs`，可隔离渲染两套 Compose 模板；不读取生产 `.env`，不启动容器。合成测试不能替代真实 VPS 验收。
