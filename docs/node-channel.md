# N01-S02：认证节点通道与独立出站桥

本项接续 [节点邮箱](node-mailbox.md)、[一次性加入](node-enrollment.md) 和 [角色凭据](node-credentials.md)，总进度见 [开发计划](development-plan.md)。它把原内部 v2 `protocol-probe` 接入真实已加入身份、管理员 API 和 Linux 出站桥；不是通用 dispatch、业务部署或常驻 Agent。

## 管理员与节点入口

管理员使用已有 Cloudflare Access 服务端验签和名单；owner 来自可信 session.actor，而非请求体：

```text
GET  /api/admin/nodes/<nodeId>/probe
POST /api/admin/nodes/<nodeId>/probe
POST body = {requestId, revision, challenge}
```

POST 要求同源 Origin 和本 session 的 `x-csrf-token`，body 沿用严格 probeRequest；revision 是节点 ledger 的版本，不是目录版本。GET 返回限定 owner/node/enrollment 的节点 revision/jobs，POST 返回同一身份范围下的 `{result:{requestId,status}}`。二者始终 `executionReady:false`，不接受 actor、任意 operation、服务、镜像或 shell 字段。用户界面向导/监控页面仍由对应 D/M 任务实施；本项交付 API/CLI，不给原固定 fixture 页面改名冒充新节点操作。

目录先限制为本人 enrolling/active 节点，不能引用别人的服务器；节点当前 joined 是最终权威。节点 joined、目录 finalize uncertain 可以提交控制 probe，不能因为目录尚未 active 就把合法身份当未加入。目录读与节点提交没有跨 DO 原子事务；节点最后再次核对实际 DO、持久 owner/node 和当前 joined。本项没有删除/归档/撤销入口。

节点通过自身 execute 文件访问：

```text
POST /node/v2/channel/<execute|observe>/<ownerId>/<nodeId>/<enrollmentId>/poll
POST /node/v2/channel/<execute|observe>/<ownerId>/<nodeId>/<enrollmentId>/report
Authorization: Bearer <本角色 token>
Content-Type: application/json
poll body = {protocolVersion:2}
report body = {protocolVersion:2,requestId,planDigest,challenge,outcome:'observed'|'unknown'}
```

只有 execute 角色可用；observe 文件在客户端即拒绝，服务器也拒绝 observe 或将 observe token 用到 execute 路径。URL 字段不是权限证明。服务器在同一节点 DO 最终同步事务内核对当前 joined、对应角色摘要和 expected enrollment，再读取当前 ledger、执行 nodeTransition、保存 claimed/回执后返回。错误 enrollment 在 transition 前拒绝，不能先消耗任务再由客户端发现 metadata 不匹配。

前置 ledger 摘要校验的 await 区间由 `blockConcurrencyWhile()` 覆盖，最终事务重新读取 ledger；未来不能移除这个并发边界后仍信任前置校验。当前无 epoch/revoked，后续 N04/N05 必须在同一权威 seam 接入，不能宣称现在已完成轮换/撤销。

节点 poll/report 响应严格为 `{protocolVersion:2,ownerId,nodeId,enrollmentId,role:'execute',executionReady:false,result}`。客户端拒绝错身份/角色/额外字段和扩大权限的回执；poll 的 result 只有 idle/claimed/unknown/expired/delivery，report 只有 observed/unknown，requestId 必须匹配。交付计划沿用完整 owner/node/serviceId=null/environment=control/operation=protocol-probe/requestId/revision/challenge/planDigest 绑定。低层 client 检查计划字段及摘要格式，桥在写 intent 前及重开 projector 中重新计算真实 SHA-256；两者保证层次不能混称。

## 开关与请求限制

新增 `ENABLE_NODE_CHANNEL=no`，没有新 binding、schema、迁移或依赖。通道需要 node mailbox、credentials、channel 三开关；管理员入口另外需要 Access/admin、catalog/REGISTRY。关闭加入/目录/管理员不隐式禁用已加入节点的通道，关闭 credentials 或 channel 则拒绝而不清数据。身份端点不依赖 channel 开关。

节点请求必须 HTTPS，无 query/cookie，Origin 缺省或同源；严格 token/path/body、固定响应错误、禁止缓存。服务未启用 503，未知路径/方法 404，基础请求拒绝 403，身份/格式/存储不确定 409。空库/schema 1 不初始化或升级，缺表、未知版本、损坏记录失败关闭。客户端固定独立确认的 HTTPS origin，与文件 origin 严格匹配，禁止 redirect、5 秒请求超时、4096 字节响应上限，不自动重试。

## Linux 一次出站桥与持久恢复

```text
node scripts/node-channel.mjs --credential <private-execute-file> --expected-origin <independently-confirmed-https-origin> --state <private-channel-state>
```

桥只读取该角色文件，输出脱敏 `{status,executionReady:false,operation:'protocol-probe'}`，固定错误不输出 token、challenge、摘要、任意上游错误。CLI 一次只执行一个 step；不装服务、不常驻、不创建凭据，也不调用 Docker、shell 或任何业务 executor。observed 仅确认控制 probe 回执，不是在线、健康或部署成功。

复用现有 Linux openJournal 的独占锁、写前记录、fsync、原子替换及 poisoned 状态；使用独立 `node-channel/v2` binding，绑定 origin/owner/node/enrollment/role，不含 token，不能复用旧 fixture/加入 journal。私有目录同 uid/0700，已有 ledger 必须同 uid、私有普通文件、非 symlink；可信父路径/主机/同 uid 写入者边界同 N03，没有强 OS 隔离承诺。

1. 获得合法 delivery 后重算完整计划摘要，先保存 started intent，再保存固定只读 observed result，最后发送原 receipt；没有可注入业务 executor。
2. result 已保存、ack 丢失：下次优先重送完全相同 receipt，不先 poll、不给新 observed 结果。云端原回执幂等。
3. intent 有而 result 无：正常重开后保存 unknown，不重新观察/执行。只有明确持久证据允许恢复；不能从意图推断成功。
4. 本地 receipt 为 unknown 或云 ack 为 unknown：持久保留两种状态，后续 step 永久返回 unknown，不再 poll。即使原 observed 结果晚到、云端因过期回 unknown，也不能以原结果解除阻断。
5. 领取响应丢失、无本地计划：不能猜 requestId/摘要或伪造 receipt。云 claimed 不重投；云 unknown 到达时保存 remote-unknown 终态，重开后仍零新 poll。
6. ack 本地写失败或其他 journal 写入不确定：poison 后停止。保留 journal，重开仅按实际持久结果恢复/重送；不重置标记。

正常 close 后重开不等于任意异常进程自动恢复。崩溃残留 owner.lock 必须核对原进程与证据，当前不自动删除。journal 1000 事件/1 MiB 上限保持，桥最多 100 个任务，与云端容量一致；100 条正常任务约 300 事件，不无限增长或自动清理。云 unknown 永久阻断，恢复/撤销仍由后续限定流程承担。

## 验证与限制

- `tests/node-channel-contract.test.mjs` 与 `tests/node-credentials.test.mjs` 校验协议和凭据边界。
- `tests/cloud/node-channel.test.mjs` 通过合成 Access 身份、本地 workerd 和持久化账本验证领取、回执、竞争、角色隔离和丢失响应；注入的传输不是外部 HTTPS 或真实多机验收。
- [安装后常驻入口](node-daemon.md)保留桥接账本的写前记录和恢复语义。仅明确的暂时网络错误和选定 HTTP 错误允许退避；协议、身份和账本错误不会因重试变成成功。

外部 TLS、真实多机隔离、凭据轮换与业务部署需另验。节点加入和控制通道使用不同授权；[加入告警的裁定](security-remediation.md)不适用于其他数据流。
