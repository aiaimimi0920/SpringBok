# 仓库安全与质量检查

以 `.github/workflows/`、`.github/dependabot.yml` 和 `scripts/ci/` 为准。检查具体提交时，分别核对工作流是否触发、任务是否跳过、报告是否完整和告警是否处理。绿色检查不等于没有告警，也不是部署授权。

## 各检查负责什么

| 工作流 | 范围 | 判定依据 |
| --- | --- | --- |
| `repository-quality.yml` | 仓库安全合同、全部三份 npm 锁审计、actionlint、Gitleaks | `scripts/ci/install-tool.sh` 固定版本与校验和；Gitleaks 扫描完整提交历史，不覆盖未提交修改 |
| `cloud-protocol.yml` | Worker 合成身份、SQLite 持久化回归、节点夹具 | 分别安装 `cloud` 和 `tests/cloud`，用本地 workerd 验证，不负责生成审计报告 |
| `codeql.yml` | Actions、JavaScript/TypeScript、Python | 分语言分析并上传 SARIF；逐条审阅数据流，不整体忽略规则 |
| `dependency-security.yml` | 固定镜像摘要的 OSV-Scanner；三份 npm 锁 | 检查输入清单、包版本、位置、JSON 和 SARIF 一致性，再保留报告并上传。开发扫描与严格发布调用的发现策略不同 |
| `contract-tests.yml`、`demo-browser.yml` | 离线合同、平台相关测试、隔离夹具与浏览器流程 | 查看对应操作系统的实际结果；模拟供应商或节点不是生产验收 |
| `pages.yml` | 共享文档、示例及公开文件白名单 | PR 只构建；发布作业仅在主干条件满足时运行，不发布控制面 |

`npm audit` 只读 `cloud`、`tests/cloud`、`tests/browser` 的锁文件，含 dev、optional、peer，阈值为 low。报告按项目子目录保存在同一个 `security-reports-validate-*` 制品中。一项审计失败仍尝试其余两项，最后返回失败。`run_dependency_audit.py` 的默认模式记录有效报告中的发现，不把扫描器故障或无效报告当作通过。见[开发安全报告](../.github/DEVELOPMENT_SECURITY.md)。

## 哪些改动会触发检查

只改根 `README.md` 或 `docs/` 直属的 `*.md` 时，PR 和主干推送不触发合同实验、Worker 与浏览器工作流。PR 仍构建文档；主干不重复发布站点。混合改动、`docs/*.json` 历史证据、`ai-docs/`、`pages/` 和工作流本身不在豁免范围。若今后把这些按路径触发的检查列为分支必需项，须先调整触发策略，避免纯文档 PR 等不到检查结果。

Repository Quality、CodeQL 和 Dependency Security 不按路径跳过。CodeQL 的报告工具自测只在 Actions 分组运行，三个语言分组仍分别扫描并上传报告。合同实验单独手动运行时也会执行仓库安全合同。

Dependabot 每周检查 GitHub Actions 和三个 npm 目录；提议更新不等于自动合并。先核对锁差异，再运行受影响的实际消费者。各工作流的触发范围不同，不因某个任务配置了定时检查就推断所有测试每周都会运行。

## 权限与复核

- 常规检查默认只读。CodeQL 和 OSV 的报告作业按需获得 `security-events: write`；Pages 发布单独使用 `pages: write` 和 `id-token: write`。执行器的 OIDC 身份不属于普通 PR 测试。
- `sba-execute*.yml` 是受控应用执行入口，不是测试步骤。手动 Docker/Komodo 集成也需要单独授权；不可为验证文档而派发。
- 变更自动化时运行 `node --test scripts/ci/security-baseline.test.mjs`、固定版本 actionlint 与 Gitleaks，核对精确 PR head 和合并后的 main。仓库文件不能证明分支保护或账号级安全设置已开启。
- 报告敏感问题按 [SECURITY.md](../SECURITY.md) 处理。已审阅的具体案例见[告警记录](security-remediation.md)，不将旧裁定推广到其他数据流。
