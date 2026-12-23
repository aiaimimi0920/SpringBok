# SEC-06 安全告警处置记录

下表针对 `46a9205d` 当时的 12 条开放告警，不代表当前数量。编号是仓库安全告警号，不是 PR 号。复查时以目标 SHA 的 OSV、CodeQL 报告和 GitHub 处置记录为准。

| 告警 | 所属路径与处置 | 验收方式 |
| --- | --- | --- |
| OSV 31、32 | `tests/cloud` 仍用于现行 Worker。通过 Miniflare 5.20261216.0 更新 `ws` 至 8.23.1，锁定 `semver` 7.8.6；去掉与新依赖树不匹配的旧覆盖。 | 三份锁 `npm audit`、OSV 重扫和 workerd 回归；检查 GHSA-37g9-w4hg-h9qr、GHSA-rfgr-cjwv-66j6 不再命中。 |
| CodeQL 1 | 本地 demo 仍可执行。直接以禁止跟随链接、非阻塞方式打开账本，检查同一文件描述符；仅 `ENOENT` 可初始化。 | `tests/demo.test.mjs`：普通及悬空链接都拒绝，不破坏目标，失败释放锁。 |
| CodeQL 2、3 | 旧 Mongo 临时诊断工具已无调用者，移除整个脚本（含候选 PR 新报的 33）。实际 M10 使用认证 ping 与索引探针，不读取共享临时日志。 | `tests/test-console.test.mjs` 检验实际脚本的探针与日志边界，保持原 M6/M10 证据。无需启动真实容器。 |
| CodeQL 4–8 | 本地配置 HTTP 测试不应把可被用户修改的磁盘示例发往网络。改为内存合成双服务配置。 | `tests/config-server.test.mjs`：编译/比较结果、跨源拒绝和请求限制不变；示例由独立测试验证。 |
| CodeQL 13、14 | 现行节点加入的 `js/file-access-to-http`，不是旧架构遗留。保留协议，补充请求白名单回归，见下。 | `tests/cloud/enrollment.test.mjs` 及 CodeQL 的逐条路径复核。 |

## 节点加入：复核与升级条件

基线 SARIF 的两个终点分别是 `src/node-enrollment/client.mjs` 的请求头和请求体。
`scripts/node-join.mjs` 从私有文件读取授权；`scripts/node-credential-export.mjs` 复用客户端，但只调用本地导出，不调用 `step()`。
浏览器测试另有合成输入。不能把这几条静态路径都解释为原始文件上传，也不能仅凭 HTTPS 就判为误报。

1. 节点协议维护者复核独立传入的 `--expected-origin`，它不能由待验证的授权文件自动推导。
   只允许与授权完全匹配的 HTTPS 源，路径只插入经验证的所有者和节点标识，禁止重定向。
2. 对照请求捕获：只用 `Authorization` 发送加入挑战，正文只准 `protocolVersion`、`enrollmentId`、
   `requestId`、`executeDigest`、`observeDigest`。执行和观察令牌原文只留在本地。丢回执后用原请求恢复。
3. 若发现额外字段、非固定目的地或重定向，阻断该版本节点加入，修复相应调用者或序列化边界，
   使违规用例在联网前失败；如已泄露则撤销相关授权并轮换受影响凭据，再重跑加入及恢复测试。
4. GitHub 上 #13、#14 已逐条标记为 `dismissed`，原因为 `mitigated`。这是对上述受限数据流的裁定，未关闭规则或排除目录。协议字段、授权来源、目标主机、重定向策略或导出入口变化时重新审查，不把历史裁定套给新告警。
