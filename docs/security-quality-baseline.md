# 仓库安全与质量检查

以 `.github/workflows/`、`.github/dependabot.yml` 和 `scripts/ci/` 为准。检查具体提交时，分别核对工作流是否触发、任务是否跳过、报告是否完整和告警是否处理。绿色检查不等于没有告警，也不是部署授权。

## 各检查负责什么

| 工作流 | 范围 | 判定依据 |
| --- | --- | --- |
| `repository-quality.yml` | 仓库安全合同、浏览器依赖审计、actionlint、Gitleaks | `scripts/ci/install-tool.sh` 固定下载版本与校验和；Gitleaks 扫描已提交的完整历史，脱敏输出，不覆盖尚未提交的修改 |
| `cloud-protocol.yml` | Worker 与 workerd 测试依赖审计、合成身份和 SQLite 持久化回归 | `cloud`、`tests/cloud` 分别安装与验证，不能用浏览器依赖锁替代 |
| `codeql.yml` | Actions、JavaScript/TypeScript、Python | 分语言分析并上传 SARIF；逐条审阅数据流，不整体忽略规则 |
| `dependency-security.yml` | 固定镜像摘要的 OSV-Scanner；三份 npm 锁 | 检查输入清单、包版本、位置、JSON 和 SARIF 一致性，再保留报告并上传。开发扫描与严格发布调用的发现策略不同 |
| `contract-tests.yml`、`demo-browser.yml` | 离线合同、平台相关测试、隔离夹具与浏览器流程 | 查看对应操作系统的实际结果；模拟供应商或节点不是生产验收 |
| `pages.yml` | 共享文档、示例及公开文件白名单 | PR 只构建；发布作业仅在主干条件满足时运行，不发布控制面 |

三个 `npm audit` 分别针对 `cloud/package-lock.json`、`tests/cloud/package-lock.json`、`tests/browser/package-lock.json`，含 dev、optional、peer，阈值为 low。不要把 OSV 的开发报告策略套给 npm audit。具体报告规则见[开发安全报告](../.github/DEVELOPMENT_SECURITY.md)。

Dependabot 每周检查 GitHub Actions 和三个 npm 目录；提议更新不等于自动合并。先核对锁差异，再运行受影响的实际消费者。各工作流的触发范围不同，不因某个任务配置了定时检查就推断所有测试每周都会运行。

## 权限与复核

- 常规检查默认只读。CodeQL 和 OSV 的报告作业按需获得 `security-events: write`；Pages 发布单独使用 `pages: write` 和 `id-token: write`。执行器的 OIDC 身份不属于普通 PR 测试。
- `sba-execute*.yml` 是受控应用执行入口，不是测试步骤。手动 Docker/Komodo 集成也需要单独授权；不可为验证文档而派发。
- 变更自动化时运行 `node --test scripts/ci/security-baseline.test.mjs`、固定版本 actionlint 与 Gitleaks，核对精确 PR head 和合并后的 main。仓库文件不能证明分支保护或账号级安全设置已开启。
- 报告敏感问题按 [SECURITY.md](../SECURITY.md) 处理。已审阅的具体案例见[告警记录](security-remediation.md)，不将旧裁定推广到其他数据流。
