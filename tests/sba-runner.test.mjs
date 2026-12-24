import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { applicationEnvironment, inspectCheckout, executeCheckout, readExecutionResult, invokePowerShell } from '../src/sba/runner.mjs';
import { LINUX_RUNTIME } from '../src/sba/runtime.mjs';
import { previewManifest } from './sba-preview-fixture.mjs';

const manifest = {
  schemaVersion: 2, id: 'sample-app', name: 'Sample app', version: '1.0.0', entrypoint: 'springbok.ps1',
  runtime: { runner: 'windows-2025', powershell: '5.1', python: '3.12', node: '22' },
  actions: { deploy: { timeoutSeconds: 60 }, update: { timeoutSeconds: 60 }, verify: { timeoutSeconds: 1 } },
  secrets: ['DEPLOY_TOKEN'],
};
const request = {
  schemaVersion: 2, taskId: 'task-test', action: 'deploy', repository: 'example/application',
  sourceSha: 'a'.repeat(40), applicationId: manifest.id, applicationVersion: manifest.version,
  environment: 'test', configuration: {}, previous: null,
};
const receipt = input => ({ schemaVersion: 2, taskId: input.taskId, action: input.action,
  sourceSha: input.sourceSha, applicationVersion: input.applicationVersion,
  status: 'deployed-unverified', checks: [{ id: 'published', passed: true }] });
const temporaryRoot = process.env.RUNNER_TEMP || (process.platform === 'win32' ? 'C:/Users/Public/nas_home/AI/GameEditor/linshi' : tmpdir());
async function fixture(t, app = manifest) {
  const base = await mkdtemp(join(temporaryRoot, 'sba-runner-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'checkout');
  await mkdir(join(root, '.sba'), { recursive: true });
  await writeFile(join(root, '.sba', 'manifest.json'), JSON.stringify(app));
  await writeFile(join(root, '.sba', 'springbok.ps1'), '# Fixture only\n');
  await writeFile(join(root, 'implementation.txt'), 'original\n');
  const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init']);
  git(['config', 'user.name', 'SBA Test']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'core.autocrlf', 'false']);
  git(['remote', 'add', 'origin', 'https://github.com/example/application.git']);
  git(['add', '.']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture']);
  return { base, root, git, input: { ...request, schemaVersion: app.schemaVersion, sourceSha: git(['rev-parse', 'HEAD']) } };
}

test('v3 SDK native child binds request and waits for durable intent before publication', {skip:!['linux','win32'].includes(process.platform) || !process.versions.node.startsWith('22.')},async t=>{
  const app={...previewManifest(),version:manifest.version,entrypoint:'entry.mjs',secrets:['DEPLOY_TOKEN'],
    runtime:process.platform==='linux'?LINUX_RUNTIME:manifest.runtime};
  const f=await fixture(t,app);
  await writeFile(join(f.root,'.sba','entry.mjs'),`
    import {writeFile} from 'node:fs/promises';
    import {join} from 'node:path';
    const {runApplication}=await import(process.env.SBA_SDK);
    await runApplication({deploy:{steps:[{id:'publish',probe:()=>[{key:'target-0',versionDigest:'d'.repeat(64)}],
      run:async ctx=>{
        if(ctx.secret('DEPLOY_TOKEN')!=='test' || process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)throw Error();
        await writeFile(join(process.env.RUNNER_TEMP,'published'),ctx.operationId);
      }}],verify:()=>({checks:[{id:'ready',passed:true}]})}});
  `);
  f.git(['add','.']);f.git(['-c','commit.gpgsign=false','commit','-m','test SDK']);
  const events=[];
  const run=await executeCheckout({checkout:f.root,request:{...f.input,sourceSha:f.git(['rev-parse','HEAD'])},tempRoot:f.base,
    environment:{...process.env,DEPLOY_TOKEN:'test',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'forbidden'},
    checkpoint:async event=>{events.push(event);return {sequence:event.sequence};}});
  assert.equal(run.result.status,'succeeded',JSON.stringify(run.result));
  assert.match(await readFile(join(run.directory,'published'),'utf8'),/^[0-9a-f]{64}$/);
  assert.deepEqual(events.map(e=>e.effects),['POSSIBLE','COMMITTED']);
});

test('v3 times legacy entrypoints and reports uncertain execution without inferring stages', async t => {
  const f = await fixture(t, { ...manifest, schemaVersion: 3, actions: { ...manifest.actions,
    preview: { timeoutSeconds: 60 }, 'destroy-preview': { timeoutSeconds: 60 } } });
  const run = invoke => executeCheckout({ checkout: f.root, request: f.input, tempRoot: f.base, environment: { DEPLOY_TOKEN: 'test' }, invoke });
  const ok = await run(async ({ resultPath }) => {
    await writeFile(resultPath, JSON.stringify({ ...receipt(f.input), schemaVersion: 3 }));
    return { exitCode: 0, timedOut: false };
  });
  assert.equal(ok.result.status, 'deployed-unverified');
  assert.ok(Number.isSafeInteger(ok.result.diagnostics.durationMs));
  assert.equal(ok.result.diagnostics.stages, undefined);
  const lost = await run(async () => ({ exitCode: null, timedOut: true }));
  assert.equal(lost.result.status, 'unknown');
  assert.equal(lost.result.diagnostics.effects, 'POSSIBLE');
  assert.equal(lost.result.diagnostics.retryable, false);
  assert.deepEqual(JSON.parse(await readFile(lost.receiptPath, 'utf8')), lost.result);
});

test('v3 mailbox forwards only validated events and acknowledges persistence before the child continues', async t => {
  const f = await fixture(t, { ...manifest, schemaVersion: 3, actions: { ...manifest.actions,
    preview: { timeoutSeconds: 60 }, 'destroy-preview': { timeoutSeconds: 60 } } });
  const events = [], event = { sequence: 1, id: 'build-runtime', status: 'started', effects: 'NONE', resources: [] };
  const run = (child, checkpoint) => executeCheckout({ checkout: f.root, request: f.input, tempRoot: f.base,
    environment: { DEPLOY_TOKEN: 'test', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'private' }, checkpoint,
    invoke: async ({ resultPath, environment }) => {
      assert.equal(environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined);
      await child(environment.SBA_CHECKPOINT_DIR);
      await writeFile(resultPath, JSON.stringify({ ...receipt(f.input), schemaVersion: 3 }));
      return { exitCode: 0, timedOut: false };
    } });
  const send = async row => { events.push(row); return { sequence: row.sequence }; };
  const publish = async (dir, row) => {
    const name = join(dir, `checkpoint-${row.sequence}`);
    await writeFile(name + '.tmp', JSON.stringify(row)); await rename(name + '.tmp', name + '.json');
  };
  const completed = { ...event, sequence: 2, status: 'succeeded' };
  const ok = await run(async dir => {
    for (const row of [event, completed]) {
      await publish(dir, row);
      const deadline = Date.now() + 5000;
      for (;;) {
        try { assert.equal(await readFile(join(dir, `checkpoint-${row.sequence}.ack`), 'utf8'), ''); break; }
        catch (error) { if (error.code !== 'ENOENT' || Date.now() > deadline) throw error; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  }, send);
  assert.equal(ok.result.status, 'deployed-unverified'); assert.deepEqual(events, [event, completed]);
  const early = await run(dir => publish(dir, event), send);
  assert.equal(early.result.errorCode, 'SBA_CHECKPOINT_UNCONFIRMED');
  const gap = await run(dir => publish(dir, completed), send);
  assert.equal(gap.result.errorCode, 'SBA_CHECKPOINT_UNCONFIRMED');
  const invalid = await run(async dir => {
    await publish(dir, { ...event, extra: 'private' }); await new Promise(resolve => setTimeout(resolve, 400));
  }, send);
  assert.equal(invalid.result.status, 'unknown'); assert.equal(events.length, 2);
  const lost = await run(async dir => {
    await publish(dir, event); await new Promise(resolve => setTimeout(resolve, 500));
  }, async () => { throw new Error('private provider exception'); });
  assert.equal(lost.result.status, 'unknown');assert.doesNotMatch(JSON.stringify(lost.result), /private/);
});

test('checkout requires exact SHA, clean files and the configured GitHub repository', async t => {
  const f = await fixture(t);
  assert.equal((await inspectCheckout(f.root, f.input)).manifest.id, manifest.id);
  await assert.rejects(inspectCheckout(f.root, request));
  await assert.rejects(inspectCheckout(f.root, { ...f.input, repository: 'other/application' }));
  await writeFile(join(f.root, 'untracked.txt'), 'dirty');
  await assert.rejects(inspectCheckout(f.root, f.input));
});

test('application environment excludes control tokens and Actions command files', () => {
  const env = applicationEnvironment({ PATH: 'safe-path', DEPLOY_TOKEN: 'deployment-value',
    GITHUB_TOKEN: 'control-value', ACTIONS_RUNTIME_TOKEN: 'runtime-value', GITHUB_ENV: 'command-file',
    OTHER_SECRET: 'unrelated-value', NODE_OPTIONS: '--import=untrusted.mjs' }, manifest, 'private-temp');
  assert.equal(env.DEPLOY_TOKEN, 'deployment-value');
  assert.equal(env.SBA_EXECUTE, '1');
  assert.equal(env.TEMP, 'private-temp');
  for (const name of ['GITHUB_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'GITHUB_ENV', 'OTHER_SECRET', 'NODE_OPTIONS']) assert.equal(env[name], undefined);
  assert.throws(() => applicationEnvironment({}, manifest, 'temp'));
  assert.throws(() => applicationEnvironment({ ...env, Path: 'conflicting-path' }, manifest, 'temp'));
  assert.throws(() => applicationEnvironment({ GITHUB_TOKEN: 'never-pass' }, { ...manifest, secrets: ['GITHUB_TOKEN'] }, 'temp'));
  assert.equal(applicationEnvironment({ Path: 'canonical-path', DEPLOY_TOKEN: 'value' }, manifest, 'temp').PATH, 'canonical-path');
});

test('ignored files and index flags cannot hide a dirty source tree', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, '.git', 'info', 'exclude'), 'ignored.txt\n');
  await writeFile(join(f.root, 'ignored.txt'), 'not from GitHub');
  await assert.rejects(inspectCheckout(f.root, f.input), /SBA_RUNNER_PREFLIGHT_FAILED/);
  await rm(join(f.root, 'ignored.txt'));
  f.git(['update-index', '--assume-unchanged', 'implementation.txt']);
  await writeFile(join(f.root, 'implementation.txt'), 'modified\n');
  assert.equal(f.git(['status', '--porcelain']), '');
  await assert.rejects(inspectCheckout(f.root, f.input), /SBA_RUNNER_PREFLIGHT_FAILED/);
});

test('Git environment overrides cannot redirect checkout inspection', async t => {
  const f = await fixture(t), previous = process.env.GIT_DIR;
  process.env.GIT_DIR = join(f.base, 'nonexistent-git-directory');
  try { assert.equal((await inspectCheckout(f.root, f.input)).input.sourceSha, f.input.sourceSha); }
  finally {
    if (previous === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previous;
  }
  f.git(['remote', 'set-url', 'origin', 'git@github.com:example/application.git']);
  await assert.rejects(inspectCheckout(f.root, f.input), /^Error: SBA_RUNNER_PREFLIGHT_FAILED$/);
});

test('runner uses fresh external files and accepts only a bound application result', async t => {
  const f = await fixture(t);
  let called = 0;
  const output = await executeCheckout({ checkout: f.root, request: f.input, tempRoot: f.base,
    environment: { DEPLOY_TOKEN: 'not-in-receipt' }, invoke: async options => {
      called++;
      assert.equal(options.timeoutSeconds, 60);
      assert.equal(options.root, f.root);
      assert.deepEqual(JSON.parse(await readFile(options.requestPath, 'utf8')), f.input);
      await writeFile(options.resultPath, JSON.stringify(receipt(f.input)));
      return { exitCode: 0, timedOut: false };
    } });
  assert.equal(called, 1);
  assert.equal(output.result.status, 'deployed-unverified');
  assert.equal((await readFile(output.receiptPath, 'utf8')).includes('not-in-receipt'), false);
  await assert.rejects(executeCheckout({ checkout: f.root, request: f.input, tempRoot: f.root }));
  const repeated = await executeCheckout({ checkout: f.root, request: f.input, tempRoot: f.base,
    environment: { DEPLOY_TOKEN: 'value' }, invoke: async () => ({ exitCode: 0, timedOut: false }) });
  assert.notEqual(repeated.directory, output.directory);
  assert.equal(repeated.result.status, 'unknown');
});

test('native SBA update calls the selected migration while retaining existing synthetic application data', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), previous = { sourceSha: f.input.sourceSha, applicationVersion: manifest.version };
  const dataPath = join(f.base, 'existing-data.json'), data = { schemaVersion: 1, users: [{ id: 'existing-user', value: 'preserve-me' }] };
  await writeFile(dataPath, JSON.stringify(data), 'utf8');
  const nextManifest = { ...manifest, version: '2.0.0' };
  await writeFile(join(f.root, '.sba', 'manifest.json'), JSON.stringify(nextManifest), 'utf8');
  await writeFile(join(f.root, '.sba', 'springbok.ps1'), `param([string]$RequestPath,[string]$ResultPath)
$ErrorActionPreference = 'Stop'
function Stage([string]$name) { [IO.File]::AppendAllText("$ResultPath.stages", "$name $([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())\n", [Text.UTF8Encoding]::new($false)) }
Stage 'parse-request'
$requestJson = [IO.File]::ReadAllText($RequestPath)
Stage 'request-read'
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
Stage 'utility-imported'
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Management/Microsoft.PowerShell.Management.psd1" -ErrorAction Stop
Stage 'management-imported'
$request = $requestJson | ConvertFrom-Json
Stage 'request-parsed'
if ($request.action -ne 'update' -or $request.previous.applicationVersion -ne '1.0.0') { exit 7 }
$data = [IO.File]::ReadAllText($request.configuration.dataPath) | ConvertFrom-Json
Stage 'data-parsed'
$data.schemaVersion = 2
$json = $data | ConvertTo-Json -Depth 8
Stage 'data-serialized'
$encoding = New-Object Text.UTF8Encoding($false)
Stage 'data-encoding'
[IO.File]::WriteAllText($request.configuration.dataPath, $json, $encoding)
Stage 'data-written'
$result = @{schemaVersion=2;taskId=$request.taskId;action=$request.action;sourceSha=$request.sourceSha;applicationVersion=$request.applicationVersion;status='succeeded';checks=@(@{id='synthetic-data-preserved';passed=($data.users[0].value -eq 'preserve-me')})}
Stage 'write-result'
[IO.File]::WriteAllText($ResultPath, ($result | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
Stage 'result-written'
`, 'utf8');
  f.git(['add', '.sba']); f.git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'synthetic update']);
  const next = { ...f.input, taskId: 'task-update', action: 'update', sourceSha: f.git(['rev-parse', 'HEAD']), applicationVersion: '2.0.0', previous, configuration: { dataPath } };
  const result = await executeCheckout({ checkout: f.root, request: next, tempRoot: f.base, environment: { ...process.env, DEPLOY_TOKEN: 'synthetic-only' } });
  const stages = await readFile(join(result.directory, 'application-result.json.stages'), 'utf8').catch(error => { if (error.code === 'ENOENT') return 'not-started'; throw error; });
  t.diagnostic(`Synthetic PowerShell fixture stages: ${stages}`);
  assert.equal(result.result.status, 'succeeded', JSON.stringify(result.result)); assert.equal(result.result.action, 'update');
  assert.deepEqual(JSON.parse(await readFile(dataPath, 'utf8')), { ...data, schemaVersion: 2 });
});

test('timeout, missing/malformed/oversized/mismatched results and false success stay unknown', async t => {
  const f = await fixture(t);
  const path = join(f.base, 'result.json');
  const ok = { exitCode: 0, timedOut: false };
  assert.equal((await readExecutionResult(path, f.input, ok)).status, 'unknown');
  assert.equal((await readExecutionResult(f.root, f.input, ok)).status, 'unknown');
  for (const value of ['invalid', ' '.repeat(32769), JSON.stringify({ ...receipt(f.input), sourceSha: 'b'.repeat(40) })]) {
    await writeFile(path, value);
    assert.equal((await readExecutionResult(path, f.input, ok)).status, 'unknown');
  }
  await writeFile(path, JSON.stringify(receipt(f.input)));
  assert.equal((await readExecutionResult(path, f.input, { exitCode: 1 })).errorCode, 'SBA_EXIT_RESULT_MISMATCH');
  assert.equal((await readExecutionResult(path, f.input, { exitCode: 0, timedOut: true })).errorCode, 'SBA_EXECUTION_TIMEOUT');
  assert.equal((await readExecutionResult(path, f.input, { exitCode: null, timedOut: false })).status, 'unknown');
  await writeFile(path, Buffer.from([0xc3, 0x28]));
  assert.equal((await readExecutionResult(path, f.input, ok)).status, 'unknown');
  for (const status of ['failed', 'unknown']) {
    await writeFile(path, JSON.stringify({ ...receipt(f.input), status, checks: [], errorCode: 'APP_STOPPED' }));
    assert.equal((await readExecutionResult(path, f.input, { exitCode: 1 })).status, status);
  }
});

test('linked .sba directories and hardlinked result files are rejected', async t => {
  const f = await fixture(t), outside = join(f.base, 'outside-sba');
  await rename(join(f.root, '.sba'), outside);
  await symlink(outside, join(f.root, '.sba'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(inspectCheckout(f.root, f.input), /SBA_RUNNER_PREFLIGHT_FAILED/);
  const original = join(f.base, 'original-result.json'), result = join(f.base, 'linked-result.json');
  await writeFile(original, JSON.stringify(receipt(f.input)));
  await link(original, result);
  assert.equal((await readExecutionResult(result, f.input, { exitCode: 0 })).status, 'unknown');
});

test('symlink entrypoints and symlink or FIFO results are rejected', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const entrypoint = join(f.root, '.sba', 'springbok.ps1');
  await rm(entrypoint);
  await symlink(join(f.base, 'outside.ps1'), entrypoint);
  await writeFile(join(f.base, 'outside.ps1'), '# outside');
  await assert.rejects(inspectCheckout(f.root, f.input));
  const original = join(f.base, 'original.json'), result = join(f.base, 'result.json');
  await writeFile(original, JSON.stringify(receipt(f.input)));
  await symlink(original, result);
  assert.equal((await readExecutionResult(result, f.input, { exitCode: 0 })).status, 'unknown');
  const fifo = join(f.base, 'result.fifo');
  execFileSync('mkfifo', [fifo]);
  assert.equal((await readExecutionResult(fifo, f.input, { exitCode: 0 })).status, 'unknown');
});

test('timeout waits for close rather than a termination request and bounds a missing close', { skip: process.platform !== 'win32', timeout: 15000 }, async () => {
  const originalSpawn = childProcess.spawn, originalExec = childProcess.execFileSync;
  const child = new EventEmitter();
  let notifyKill;
  const killed = new Promise(resolve => { notifyKill = resolve; });
  child.pid = 123;
  child.kill = () => { notifyKill(); return true; };
  childProcess.spawn = () => child;
  childProcess.execFileSync = command => { assert.equal(command, 'taskkill.exe'); };
  syncBuiltinESMExports();
  const options = { root: 'synthetic', entrypoint: 'synthetic.ps1', requestPath: 'request.json',
    resultPath: 'result.json', environment: {}, timeoutSeconds: 0.001 };
  try {
    let settled = false;
    const pending = invokePowerShell(options).then(result => { settled = true; return result; });
    await killed;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'termination request is not process closure');
    child.emit('error', new Error('synthetic kill failure'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'a kill error must not bypass the close grace');
    child.emit('close', 0);
    assert.deepEqual(await pending, { exitCode: null, timedOut: true });
    // 第二次不发出 close，必须由固定宽限上限结束，不能无限等待。
    const bounded = await invokePowerShell(options);
    assert.deepEqual(bounded, { exitCode: null, timedOut: true });
    child.emit('close', 0);
  } finally {
    child.emit('close', null);
    childProcess.spawn = originalSpawn;
    childProcess.execFileSync = originalExec;
    syncBuiltinESMExports();
  }
});

test('native PowerShell receives spaced paths as arguments and has a bounded timeout', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const entrypoint = join(f.base, 'native fixture.ps1');
  const requestPath = join(f.base, 'request input.json'), resultPath = join(f.base, 'result output.json');
  await writeFile(requestPath, JSON.stringify(f.input));
  await writeFile(entrypoint, 'param([string]$RequestPath,[string]$ResultPath)\n[IO.File]::WriteAllText($ResultPath,[IO.File]::ReadAllText($RequestPath),[Text.UTF8Encoding]::new($false))\n');
  const options = { root: f.root, entrypoint, requestPath, resultPath,
    environment: applicationEnvironment({ ...process.env, DEPLOY_TOKEN: 'synthetic' }, manifest, f.base), timeoutSeconds: 10 };
  assert.deepEqual(await invokePowerShell(options), { exitCode: 0, timedOut: false });
  assert.deepEqual(JSON.parse(await readFile(resultPath, 'utf8')), f.input);
  await writeFile(entrypoint, 'Start-Sleep -Seconds 30\n');
  assert.equal((await invokePowerShell({ ...options, timeoutSeconds: 1 })).timedOut, true);
});

test('native executor validates checkout, invokes the entrypoint once and returns a bound receipt', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, '.sba', 'springbok.ps1'), `param([string]$RequestPath,[string]$ResultPath)
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Management/Microsoft.PowerShell.Management.psd1" -ErrorAction Stop
$input = Get-Content -LiteralPath $RequestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$result = [ordered]@{schemaVersion=2; taskId=$input.taskId; action=$input.action; sourceSha=$input.sourceSha; applicationVersion=$input.applicationVersion; status='deployed-unverified'; checks=@(@{id='fixture-ready'; passed=$true})}
[IO.File]::WriteAllText($ResultPath, ($result | ConvertTo-Json -Depth 5 -Compress), [Text.UTF8Encoding]::new($false))
`);
  f.git(['add', '.sba/springbok.ps1']);
  f.git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'native fixture']);
  f.input.sourceSha = f.git(['rev-parse', 'HEAD']);
  const output = await executeCheckout({ checkout: f.root, request: f.input, tempRoot: f.base,
    environment: { ...process.env, DEPLOY_TOKEN: 'synthetic' } });
  assert.equal(output.result.status, 'deployed-unverified');
  assert.equal(output.result.sourceSha, f.input.sourceSha);
  assert.deepEqual(output.result.checks, [{ id: 'fixture-ready', passed: true }]);
  assert.deepEqual(JSON.parse(await readFile(output.receiptPath, 'utf8')), output.result);
});

test('native Node .mjs entrypoint executes directly without PowerShell and produces a verified receipt', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const nodeManifest = { ...manifest, entrypoint: 'springbok.mjs' };
  await rm(join(f.root, '.sba', 'springbok.ps1'));
  await writeFile(join(f.root, '.sba', 'manifest.json'), JSON.stringify(nodeManifest), 'utf8');
  await writeFile(join(f.root, '.sba', 'springbok.mjs'), `import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const reqPath = args[args.indexOf('-RequestPath') + 1];
const resPath = args[args.indexOf('-ResultPath') + 1];
const req = JSON.parse(readFileSync(reqPath, 'utf8'));
if (!process.env.DEPLOY_TOKEN || process.env.GITHUB_TOKEN) process.exit(9);
writeFileSync(resPath, JSON.stringify({
  schemaVersion: req.schemaVersion, taskId: req.taskId, action: req.action,
  sourceSha: req.sourceSha, applicationVersion: req.applicationVersion,
  status: 'succeeded', checks: [{ id: 'mjs-ready', passed: true, durationMs: 12 }]
}), 'utf8');
`, 'utf8');
  f.git(['add', '-A', '.sba']);
  f.git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'native mjs entrypoint']);
  f.input.sourceSha = f.git(['rev-parse', 'HEAD']);
  const output = await executeCheckout({ checkout: f.root, request: f.input, tempRoot: f.base,
    environment: { ...process.env, DEPLOY_TOKEN: 'synthetic-mjs-token', GITHUB_TOKEN: 'must-strip' } });
  assert.equal(output.result.status, 'succeeded');
  assert.deepEqual(output.result.checks, [{ id: 'mjs-ready', passed: true, durationMs: 12 }]);
});
