import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(resolve(root, path), "utf8").replaceAll("\r\n", "\n");
const workflowNames = readdirSync(resolve(root, ".github/workflows"));

test("security workflows keep least privilege and untrusted PR boundaries", () => {
  for (const name of workflowNames) {
    const workflow = read(`.github/workflows/${name}`);
    assert.match(workflow, /contents: read/);
    assert.match(workflow, /persist-credentials: false/);
    assert.match(workflow, /timeout-minutes:/);
    assert.doesNotMatch(workflow, /pull_request_target|secrets\.|contents: write|packages: write/);
    if (!["sba-execute.yml", "sba-execute-linux.yml", "sba-oidc-diagnostic.yml", "pages.yml"].includes(name)) assert.doesNotMatch(workflow, /id-token:/);
    if (name !== "pages.yml") assert.doesNotMatch(workflow, /pages: write/);
    for (const [, ref] of workflow.matchAll(/uses:\s+([^\s]+) /g)) {
      assert.match(ref, /@[a-f0-9]{40}$/);
    }
  }
});

test('public documentation publishes only on main with isolated Pages permissions', () => {
  const workflow = read('.github/workflows/pages.yml');
  assert.match(workflow, /^permissions:\n  contents: read/m);
  assert.match(workflow, /publish:\n    if: github.ref == 'refs\/heads\/main' && github.event_name != 'pull_request'/);
  assert.match(workflow, /permissions:\n      pages: write\n      id-token: write/);
  assert.equal([...workflow.matchAll(/id-token: write/g)].length, 1);
  assert.match(workflow, /environment:\n      name: github-pages/);
  assert.match(workflow, /path: \$\{\{ runner.temp \}\}\/springbok-pages/);
  assert.doesNotMatch(workflow, /CLOUDFLARE|SBA_EXECUTE|secrets\.|enablement|contents: write/);
  assert.match(workflow, /node --test pages\/docs.test.mjs/);
});

test('only non-published prose may skip runtime suites; security checks always run', () => {
  const ignore = "    paths-ignore: [README.md, 'docs/*.md']";
  for (const name of ['contract-tests', 'cloud-protocol', 'demo-browser', 'pages']) {
    const triggers = read(`.github/workflows/${name}.yml`).split('permissions:')[0];
    assert.ok(triggers.includes(`  push:\n    branches: [main]\n${ignore}\n`), name);
    assert.ok(triggers.includes(`  pull_request:\n${name === 'pages' ? '' : ignore + '\n'}  push:`), name);
  }
  for (const name of ['repository-quality', 'codeql', 'dependency-security']) {
    const workflow = read(`.github/workflows/${name}.yml`);
    assert.doesNotMatch(workflow.split('jobs:')[0], /\bpaths(-ignore)?:/);
    assert.match(workflow, /\n  pull_request:/);
    assert.match(workflow, /\n  push:/);
  }
  assert.match(read('.github/workflows/repository-quality.yml'), /run: node --test scripts\/ci\/security-baseline\.test\.mjs/);
});

test("OIDC diagnostic is manual, exact-tag guarded and has no application or deployment capability", () => {
  const workflow = read(".github/workflows/sba-oidc-diagnostic.yml");
  assert.match(workflow, /^permissions:\n  contents: read\njobs:/m);
  assert.match(workflow, /    permissions:\n      contents: read\n      id-token: write/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /pull_request|push:|secrets\.|CLOUDFLARE|SBA_REQUEST_JSON/);
  assert.equal([...workflow.matchAll(/id-token: write/g)].length, 1);
  const script = read("scripts/sba-oidc-diagnostic.mjs");
  assert.match(script, /refs\/tags\/sba-oidc-diagnostic-/);
  assert.match(script, /jwtVerify\(token/);
  assert.doesNotMatch(script, /executeCheckout|requestSource|CLOUDFLARE|sbaStub|createGithubExecutor/);
  assert.match(script, /SBA_OIDC_DIAGNOSTIC_UNCONFIRMED/);
});

test("secret and workflow scanners have exact verified releases and fail closed", () => {
  const install = read("scripts/ci/install-tool.sh");
  assert.match(install, /set -euo pipefail/);
  assert.match(install, /sha256sum --check --status/);
  assert.match(install, /v1\.7\.12\//);
  assert.match(install, /v8\.30\.1\//);
  assert.equal([...install.matchAll(/sha256=[a-f0-9]{64}/g)].length, 2);
  const quality = read(".github/workflows/repository-quality.yml");
  assert.match(quality, /fetch-depth: 0/);
  assert.match(quality, /gitleaks" git --redact=100 --no-banner --exit-code=42/);
  assert.match(quality, /scripts\/security_findings\.py gitleaks/);
  assert.match(quality, /if-no-files-found: error/);
  assert.doesNotMatch(quality, /continue-on-error|\|\| true/);
});

test("Dependabot tracks Actions with bounded pull requests", () => {
  const config = read(".github/dependabot.yml");
  assert.match(config, /package-ecosystem: github-actions/);
  assert.match(config, /interval: weekly/);
  assert.match(config, /open-pull-requests-limit: [1-5]/);
});

test("browser fonts use bounded official HTTPS transport and trusted apt checksums", () => {
  for (const name of ['demo-browser', 'test-console-integration']) {
    const workflow = read(`.github/workflows/${name}.yml`);
    assert.match(workflow, /run: bash scripts\/ci\/install-browser-fonts\.sh/);
    assert.doesNotMatch(workflow, /apt-get download|continue-on-error|\|\| true/);
  }
  const script = read('scripts/ci/install-browser-fonts.sh');
  assert.match(script, /set -euo pipefail/);
  assert.match(script, /apt-cache show --no-all-versions fonts-noto-cjk/);
  assert.match(script, /\^Filename: /);
  assert.match(script, /\^SHA256: /);
  assert.match(script, /https:\/\/archive\.ubuntu\.com\/ubuntu\/\$filename/);
  assert.match(script, /--proto '=https' --proto-redir '=https'/);
  assert.match(script, /--connect-timeout 10 --max-time 90 --retry 1 --retry-max-time 150/);
  assert.match(script, /sha256sum --check --strict/);
  assert.ok(script.indexOf("sha256sum --check --strict") < script.indexOf("dpkg-deb --extract"));
  assert.match(script, /fc-list :lang=zh family \| grep -q 'Noto Sans CJK'/);
  assert.doesNotMatch(script, /apt-get download|\|\| true/);
  assert.match(read('.github/workflows/demo-browser.yml'), /timeout 120s node tests\/browser\/demo.mjs/);
  assert.match(read('tests/browser/demo.mjs'), /page.setDefaultTimeout\(30_000\)/);
});

test("npm and OSV cover the same locked projects without running package scripts", () => {
  const quality = read(".github/workflows/repository-quality.yml");
  const osv = read('.github/workflows/dependency-security.yml');
  const projects = ['cloud', 'tests/cloud', 'tests/browser'];
  assert.ok(quality.includes(`for project in ${projects.join(' ')}; do`));
  assert.match(quality, /python3 scripts\/run_dependency_audit\.py npm --output "\.tmp\/security-reports\/\$project"/);
  assert.match(quality, /npm audit --package-lock-only --include=dev --include=optional --include=peer --audit-level=low/);
  assert.match(quality, /--prefix "\$project" --json \|\| status=\$\?\s+done\s+exit "\$status"/);
  assert.doesNotMatch(quality, /npm (ci|install)|--omit|continue-on-error|\|\| true/);
  assert.match(osv, /image="ghcr\.io\/google\/osv-scanner@sha256:8108ae94eadea5a02c9bec6e646909d5b790b44bd62d7f5b7f0b1d6d0ffc7734"/);
  for (const project of projects) {
    assert.ok(existsSync(resolve(root, project, 'package-lock.json')));
    assert.ok(osv.includes(`--lockfile=/github/workspace/${project}/package-lock.json`));
    assert.equal(osv.split(`--lockfile ${project}/package-lock.json`).length - 1, 2);
  }
});

test("contract lab makes no unsupported product stack or release claims", () => {
  const readme = read("README.md");
  assert.match(readme, /历史 Komodo 路线的生产接入与许可需独立评估/);
  assert.match(readme, /本仓库不 fork 或捆绑 Komodo/);
  assert.match(read(".github/workflows/codeql.yml"), /language: \[actions, javascript-typescript, python\]/);
  assert.doesNotMatch(workflowNames.join(" "), /release|deploy/);
  for (const path of ["package.json", "package-lock.json", "Cargo.toml", "LICENSE"]) {
    assert.equal(existsSync(resolve(root, path)), false, path);
  }
});

test("SBA native execution checks run on Windows without deployment credentials", () => {
  const workflow = read(".github/workflows/contract-tests.yml");
  assert.match(workflow, /sba-windows:\s+runs-on: windows-2025\s+timeout-minutes: 5/);
  assert.match(workflow, /node --test tests\/sba-contract\.test\.mjs tests\/sba-runner\.test\.mjs tests\/sba-workflow\.test\.mjs tests\/sba-source\.test\.mjs/);
  assert.match(workflow, /tests\/sba-preview\.test\.mjs/);
  assert.match(read("tests/cloud/package.json"), /upgrade-preview\.test\.mjs/);
  assert.match(read(".github/workflows/demo-browser.yml"), /node tests\/browser\/upgrade-preview\.mjs/);
  assert.doesNotMatch(workflow, /secrets\.|CLOUDFLARE_API_TOKEN|SBA_EXECUTE:/);
});

test("CodeQL initialization and analysis share an exact release pin", () => {
  const workflow = read(".github/workflows/codeql.yml");
  const pins = [...workflow.matchAll(/uses:\s+github\/codeql-action\/(init|analyze)@([a-f0-9]{40})(?=\s|$)/g)];
  assert.deepEqual(pins.map(([, action]) => action).sort(), ["analyze", "init"]);
  assert.equal(new Set(pins.map(([, , pin]) => pin)).size, 1, "mixed CodeQL versions cannot read each other's configuration");
  assert.match(read(".github/dependabot.yml"), /groups:\s+codeql-actions:\s+patterns:\s+- "github\/codeql-action\/\*"/);
});

test("systemd acceptance remains isolated to a disposable hosted account and preserves fatal-state policy", () => {
  const script = read("scripts/ci/node-user-service.sh");
  assert.match(script, /GITHUB_ACTIONS:-.*true.*RUNNER_ENVIRONMENT:-.*github-hosted/);
  assert.match(script, /! id "\$name"/);
  assert.ok(script.indexOf('trap cleanup EXIT') < script.indexOf('sudo loginctl enable-linger'));
  assert.match(script, /run_phase exercise/); assert.match(script, /run_phase restart/); assert.match(script, /run_phase disabled/);
  assert.doesNotMatch(script, /--privileged|userdel|rm -rf|\|\| true/);
  const source = read("src/node-service/user-unit.mjs");
  assert.match(source, /Restart=no/); assert.match(source, /TimeoutStopSec=30s/);
  assert.doesNotMatch(source, /execSync|spawn|unlinkSync\([^)]*lock|Restart=always/);
});

test("SBA execution grants OIDC only to the manual hosted execution job", () => {
  const workflow = read(".github/workflows/sba-execute.yml");
  assert.match(workflow, /on:\s+workflow_dispatch:/);
  assert.doesNotMatch(workflow, /pull_request|push:|schedule:|workflow_call|environment:|secrets\./);
  assert.match(workflow, /permissions:\n  contents: read\njobs:\n  execute:\n    runs-on: windows-2025\n    timeout-minutes: 80\n    permissions:\n      contents: read\n      id-token: write/);
  assert.equal([...workflow.matchAll(/id-token:/g)].length, 1);
  assert.match(workflow, /run: node scripts\/sba-workflow\.mjs/);
  assert.match(workflow, /sba-receipt\/receipt\.json/);
});

test('Linux executor uses a complete trusted runtime and the same verified interpreter as native CI', () => {
  const workflow = read('.github/workflows/sba-execute-linux.yml');
  assert.match(workflow, /on:\s+workflow_dispatch:/);
  assert.match(workflow, /runs-on: ubuntu-24\.04/);
  assert.doesNotMatch(workflow, /pull_request|push:|schedule:|workflow_call|environment:|secrets\./);
  assert.equal([...workflow.matchAll(/id-token: write/g)].length, 1);
  assert.match(workflow, /bash scripts\/ci\/install-sba-pwsh\.sh/);
  assert.match(workflow, /sba-receipt\/receipt\.json/);
  const installer = read('scripts/ci/install-sba-pwsh.sh');
  assert.match(installer, /version=7\.6\.9/);
  assert.match(installer, /sha256=1da6d6d6035d651f20e70ddee7c4c15ac6ab8b9fb40ee92240d91263f28a884b/);
  assert.match(installer, /--proto '=https' --proto-redir '=https'/);
  assert.ok(installer.indexOf('sha256sum --check --strict') < installer.indexOf('tar --extract'));
  assert.match(read('.github/workflows/contract-tests.yml'), /sba-linux:\s+runs-on: ubuntu-24\.04/);
  assert.match(read('.github/workflows/contract-tests.yml'), /SBA_NATIVE_LINUX_TEST: 'yes'/);
});

test('every cloud workerd test file is registered in tests/cloud/package.json', () => {
  const pkg = JSON.parse(read('tests/cloud/package.json'));
  const listed = new Set(pkg.scripts.test.split(/\s+/).filter(token => token.endsWith('.test.mjs')));
  const actual = readdirSync(resolve(root, 'tests/cloud')).filter(name => name.endsWith('.test.mjs')).sort();
  assert.deepEqual([...listed].sort(), actual);
});
