# OPT-AUDIT-02：代码审查与 API key 部署

历史审查基线 `ce5a46f`（2026-12-01）。以下是该次审查的发现，不是当前授权表或待办清单。现行入口见[部署 API](../ai-docs/api.md)、[管理 API](../ai-docs/management-api.md)及[服务生命周期](service-lifecycle.md)。

## 已处理范围

- 增加独立 `/api/v1` API key 入口，固定 owner、只存 hash，复用已有计划、
  确认、持久任务、一次性派发/许可与认证回执；配置及调用合同由 `ai-docs/api.md` 共享。
  首版限时 grant 最长 90 天；API-02 按用户授权增加 `expiresAt: null` 的可撤销永久 key。
- v1 机器委托只在原资源身份完整相同时采用刷新后的登记 revision，保留新鲜度和 CAS。
- 新独立验证使用当前受信 executor，配置失败不消费唯一资格；已有 child 保持原 pin。
- GitHub 目录上游不可用按失败返回，不伪装成应用声明 invalid。
- 心跳拒绝重用保留样本的旧 bootId；父凭据轮换对完整派生连接集合做最终事务 CAS。
- 清理恢复接受合同允许的完整父回执（可选 durationMs、diagnostics），继续严格认证。
- 服务刷新失败显示不可用并撤回新鲜动作能力，保留历史回执；连接写入期间的恢复刷新
  在写操作收尾后合并为一次只读刷新，不重复写入。
- AI/Pages 共用 API 参考，修正预升级 urls 归属及示例验证说明。

审查覆盖控制面身份/存储与部署模块、执行及节点主路径、管理前端控制器、Pages 和全部
工作流，并核对相关测试与调用点。不是所有 CSS、历史 shell、报告工具和测试逐行审计。

## 保留的独立问题

- stale `deleting` 的只读收尾需要能证明旧执行已退出，不能仅按超时释放删除状态。
- preparation recovery 的 plan/submit 间账号 lane 竞争涉及跨 DO 一次性恢复权，不能用
  新增一次读取假装原子化；需独立一致性设计与故障验证。
- Linux 私有文件读取仍需单独处理 FIFO 在 fstat 前阻塞，以及实际读取字节上限。
- 节点安装临时文件与 release 同目录的崩溃续装边界需独立验证，不能直接清理现场。

继续处理前按当前源码和相应测试重新核实；不得重放未知操作、删除锁或覆盖持久记录。

## 验收与发布边界

Worker 合同使用实际 workerd/SQLite 和合成身份、供应商；浏览器回归使用本机 Chrome
与合成 provider。普通合同、Linux 特定行为、文档测试和站点构建分别记录结果。
它们不证明真实 Access、Cloudflare token 权限、业务数据迁移或永久删除已验收。

控制面发布必须先读取并保留实际线上 vars、secrets bindings、DO、迁移、域名、调度与
executor 配置。Wrangler 管理认证与应用部署 API key 是不同凭据；新增 API key 不能
恢复过期的 Wrangler OAuth。认证失败时不能用测试模板覆盖生产或报告发布成功。
