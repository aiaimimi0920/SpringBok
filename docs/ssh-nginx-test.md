# VPS-18 受管 Nginx 隔离验收

2027-01-02 在本机 KVM 创建独立 Linux 虚拟服务器，内核 `7.3.11-0-virt`，Docker 29.10.2、Compose v5.8.1、Nginx 1.30.9。OpenSSH 和 HTTP 只映射本机回环。控制面使用本地 workerd、SQLite Durable Object、测试 Access 身份和 `tests/cloud/ssh-local-vault.mjs` 的回环地址映射。部署客户端使用普通部署 key 与 CSRF。主机初始化、登记公钥和故障注入由隔离环境管理员独立完成。使用本地注册表的两个带 OCI 标签的 HTTP 协议探针镜像，源码提交标签为夹具值。未使用外部云 VPS、线上控制面、真实 IAP、生产 Nginx 或 Gateway 业务镜像。

## 最后一轮任务

| 事件 | 任务 ID | 观察 |
| --- | --- | --- |
| 首装 | `06cdad1b-ab73-46de-baaa-4d231ea76c15` | healthy，作为固定实例 |
| 预览后写入无效片段 | `b4eb663a-7767-4539-a2a1-be9e3d130cf3` | rejected / NGINX_CHECK_FAILED，保留外部改动 |
| 文件不可替换 | `d17d5758-6421-44a3-8a3d-45e8efc2af78` | restored / NGINX_RESTORED |
| reload 无法通知 master | `f7a965c1-1431-4e1a-87ca-ad689cf00837` | restored / NGINX_RESTORED |
| 原签名票自然过期 | `ea31d0b8-b7a1-4a49-864c-e568d04d82b7` | HTTP 409，未派发 |
| 仅片段 1 → 2 | `d4f87505-3482-49c4-bf6b-805323dd67a8` | healthy，原镜像 |
| 独立验证 | `43968904-4ebc-4cf2-b796-fb18cadc64ae` | healthy |
| 镜像 1 → 2 并切回片段 1 | `c2642631-9cfe-45d9-add6-73a4f7c74b71` | healthy，实例不变 |
| 再启用透传 | `9163b41b-d4bb-456a-83c9-c826a6c0b306` | healthy，现场回读为 2 |

- 片段 1 为 `sha256:73d5ee42aa80125f2032e24e4ed9c4598ec786857c7cb1d845c9a995a70e51fd`，片段 2 为 `sha256:e9f3fe04696300f0bee853cba027116c905155ddb0fe3d48a53bae3b444479fa`。两次恢复后均重新查询，确认原片段 1 和原容器健康。重复提交返回同一任务，另一张旧父票、错误端口、额外路径被拒绝。
- 另在主机上持有目录锁，确认并发调用失败。打开 SSE，切换到版本 1 后在确认前断开输入，第二客户端在持锁期无法读取，helper 自动恢复为版本 2。原 SSE 跨两次 reload 收到 `[DONE]`。
- 两个精确路径分别以 JSON 和实际 Zstd 压缩请求得到 200，应用验证解压内容。无认证为 401，非白名单头被拦截，其他路径不透传 Content-Encoding。WebSocket 返回 101 和文本帧，SSE 首帧约 1 ms，随后收到结束帧。`nginx -T` 确认 200、2000r/m、burst 333、两处 128m 及原超时。未压测容量或 128 MiB 边界。

## 复验范围

使用 `node --test tests/ssh-nginx.test.mjs tests/ssh-remote.test.mjs tests/ssh-iap.test.mjs` 验模板、受限布局和远端合同，`node --test tests/cloud/vps.test.mjs tests/cloud/deployment-key.test.mjs` 验授权、任务和恢复。真实主机另按[站点登记](../ai-docs/vps.md)和[部署 API](../ai-docs/api.md)在可丢弃环境按表顺序复验。只在隔离机注入文件不可替换和主进程信号故障，测试结束核实原主进程及文件属性。替换为真实 Gateway 后还需核验业务鉴权、实际上下游响应、PostgreSQL/Redis 身份、持久化目录和公开入口。
