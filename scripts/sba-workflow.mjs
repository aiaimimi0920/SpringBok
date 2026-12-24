import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { devNull } from 'node:os';
import { pathToFileURL } from 'node:url';
import { inspectCheckout, executeCheckout, nativeEntrypointInterpreter } from '../src/sba/runner.mjs';
import { runtimeProfile, workflowProfile } from '../src/sba/runtime.mjs';
import { canonicalSba, sbaDigest } from '../cloud/sba-control.mjs';
import { requestSource, decodeSourceResponse } from '../src/sba/source.mjs';
import { hashBytes, prepareModules } from '../src/sba/pipeline.mjs';
const reject = () => { throw new Error('SBA_WORKFLOW_REJECTED'); };

export async function workflowInput(env) {
  const sha = env.SBA_EXECUTOR_SHA;
  const workflowPath = env.GITHUB_WORKFLOW_REF?.split('@')[0]?.slice(`${env.GITHUB_REPOSITORY}/`.length);
  let profile;
  try { profile = workflowProfile(workflowPath); } catch { reject(); }
  if (!/^[a-f0-9]{40}$/.test(sha) || env.GITHUB_SHA !== sha || env.GITHUB_WORKFLOW_SHA !== sha ||
      env.GITHUB_REF !== `refs/tags/sba-executor-${sha}` || env.GITHUB_REF_TYPE !== 'tag' ||
      env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_RUN_ATTEMPT !== '1' ||
      env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
      !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID) || !Number.isSafeInteger(Number(env.GITHUB_RUN_ID)) ||
      env.GITHUB_WORKFLOW_REF !== `${env.GITHUB_REPOSITORY}/${profile.workflowPath}@${env.GITHUB_REF}` ||
      typeof env.SBA_REQUEST_JSON !== 'string' || Buffer.byteLength(env.SBA_REQUEST_JSON) > 49152 ||
      !/^[a-f0-9]{64}$/.test(env.SBA_REQUEST_SHA256)) reject();
  if (await sbaDigest(env.SBA_REQUEST_JSON) !== env.SBA_REQUEST_SHA256) reject();
  const request = JSON.parse(env.SBA_REQUEST_JSON);
  if (!['deploy', 'update', 'verify', 'preview', 'destroy-preview', 'repair', 'recover'].includes(request.action) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(request.repository) ||
      !/^[a-f0-9]{40}$/.test(request.sourceSha) || !/^[a-z][a-z0-9-]{1,62}$/.test(request.taskId)) reject();
  const origin = new URL(env.SBA_RUNNER_ORIGIN);
  if (origin.protocol !== 'https:' || origin.origin !== env.SBA_RUNNER_ORIGIN || origin.username || origin.password) reject();
  return { request, endpoint: `${origin.origin}/sba/v2/permit`, executorSha: sha, runId: Number(env.GITHUB_RUN_ID), workflowPath: profile.workflowPath };
}
async function readJson(url, options, fetchImpl, maxBytes = 524288) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetchImpl(url, { ...options, redirect: 'manual', signal: controller.signal });
    if (response.status !== 200 || !response.body) { await response.body?.cancel(); reject(); }
    const reader = response.body.getReader(), chunks = []; let size = 0;
    try { for (;;) { const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > maxBytes) reject(); chunks.push(value); } }
    finally { await reader.cancel().catch(() => {}); }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally { clearTimeout(timer); controller.abort(); }
}
function git(args, cwd, environment, input) {
  const env = { PATH: environment.PATH ?? environment.Path, SYSTEMROOT: environment.SYSTEMROOT ?? environment.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : devNull, GIT_TERMINAL_PROMPT: '0' };
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.fsmonitor=false', ...args], {
    cwd, env, input, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
async function checkoutApplication({ request, directory, environment, executorSha, authorizeSource }) {
  if (git(['rev-parse', 'HEAD'], environment.GITHUB_WORKSPACE, environment) !== executorSha) reject();
  const source = await decodeSourceResponse(await authorizeSource(), request.sourceSha);
  const checkout = join(directory, 'application'); await mkdir(checkout);
  git(['init', '--quiet'], checkout, environment);
  git(['remote', 'add', 'origin', `https://github.com/${request.repository}.git`], checkout, environment);
  await writeFile(join(checkout, '.git', 'shallow'), `${source.shallow}\n`, { encoding: 'utf8', flag: 'wx' });
  git(['unpack-objects', '--strict'], checkout, environment, source.pack);
  git(['checkout', '--quiet', '--detach', request.sourceSha], checkout, environment);
  return inspectCheckout(checkout, request);
}
export async function fetchBuilds({request,endpoint},manifest,directory,requestDigest,getIdentity,fetchImpl) {
  const plan=request.executionPlan;
  if (!plan) return;
  const root=await mkdtemp(join(directory,'build-'));
  await prepareModules(manifest.pipeline,plan.skip,async m=>{
    if(m.kind==='data')return;
    const row=plan.artifacts.find(a=>a.id===m.id);
    const response=await fetchImpl(new URL('/sba/v2/source',endpoint).href,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(60000),
      headers:{authorization:`Bearer ${await getIdentity()}`,'content-type':'application/json'},
      body:JSON.stringify({taskId:request.taskId,requestDigest,artifact:m.id})});
    if(response.status!==200 || response.headers.get('content-type')!=='application/octet-stream' || !response.body) {
      await response.body?.cancel(); reject();
    }
    const bytes=new Uint8Array(row.size);let size=0;
    for await(const chunk of response.body){bytes.set(chunk,size);size+=chunk.length;}
    if(size!==row.size || await hashBytes(bytes)!==row.sha256)reject();
    await writeFile(join(root,`module-${m.id}`),bytes,{flag:'wx',mode:0o400});
  });
  return root;
}
export async function runSbaWorkflow({ environment = process.env, fetchImpl = fetch, checkout = checkoutApplication,
  execute = executeCheckout, tempRoot = environment.RUNNER_TEMP, onStage = () => {}, onSourceFailure = () => {} } = {}) {
  onStage('input');
  const input = await workflowInput(environment);
  onStage('workspace');
  const temporary = await realpath(tempRoot), directory = await mkdtemp(join(temporary, 'sba-workflow-'));
  let identity, identityAt = 0;
  const getIdentity = async (force = false) => {
    if (identity && !force && Date.now() - identityAt < 180000) return identity;
    onStage('oidc');
    const oidcUrl = new URL(environment.ACTIONS_ID_TOKEN_REQUEST_URL);
    if (oidcUrl.protocol !== 'https:' || oidcUrl.username || oidcUrl.password || oidcUrl.port ||
        !oidcUrl.hostname.endsWith('.actions.githubusercontent.com') || !environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN) reject();
    oidcUrl.searchParams.set('audience', input.endpoint);
    const response = await readJson(oidcUrl.href, { headers: { authorization: `Bearer ${environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } }, fetchImpl);
    if (typeof response.value !== 'string' || !response.value || response.value.length > 16384) reject();
    identity = response.value; identityAt = Date.now(); return identity;
  };
  const authorizeSource = async () => {
    const token = await getIdentity(); onStage('source');
    const bytes = await requestSource(new URL('/sba/v2/source', input.endpoint).href, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: input.request.taskId, requestDigest: environment.SBA_REQUEST_SHA256 }), fetchImpl, onFailure: onSourceFailure,
    });
    onStage('checkout'); return bytes;
  };
  onStage('checkout');
  const started=performance.now();
  const checked = await checkout({ ...input, directory, environment, authorizeSource });
  const checkoutMs=Math.round(performance.now()-started);
  if (canonicalSba(checked.input) !== canonicalSba(input.request)) reject();
  if (runtimeProfile(checked.manifest.runtime).workflowPath !== input.workflowPath) reject();
  // 取得不可重放的部署秘密之前，先确认声明 runtime 与本机及固定工具匹配。
  if (execute === executeCheckout) nativeEntrypointInterpreter(checked.manifest);
  if (input.request.executionPlan) onStage('artifacts');
  const buildsAt=performance.now();
  const buildDirectory=await fetchBuilds(input,checked.manifest,directory,environment.SBA_REQUEST_SHA256,getIdentity,fetchImpl);
  const artifactsMs=buildDirectory?Math.round(performance.now()-buildsAt):null;
  const token = await getIdentity();
  onStage('permit');
  // 不重试：POST 的任何丢响应都可能已经消费许可。
  const permit = await readJson(input.endpoint, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ taskId: input.request.taskId, requestDigest: environment.SBA_REQUEST_SHA256 }) }, fetchImpl, 1024 * 1024);
  if (!/^[a-f0-9]{64}$/.test(permit.permitId) || permit.requestDigest !== environment.SBA_REQUEST_SHA256 ||
      canonicalSba(permit.request) !== canonicalSba(input.request) || canonicalSba(permit.manifest) !== canonicalSba(checked.manifest) ||
      !permit.secrets || typeof permit.secrets !== 'object' || Array.isArray(permit.secrets) ||
      canonicalSba(Object.keys(permit.secrets).sort()) !== canonicalSba([...checked.manifest.secrets].sort()) ||
      Object.values(permit.secrets).some(value => typeof value !== 'string' || !value)) reject();
  onStage('execution');
  const checkpointUrl = new URL('/sba/v2/checkpoint', input.endpoint).href;
  const checkpoint = permit.checkpointEndpoint === checkpointUrl && input.request.schemaVersion === 3 &&
    input.request.action !== 'verify' && /^dc-[a-f0-9]{32}$/.test(input.request.taskId) ? async event => {
      const bearer = await getIdentity();
      return readJson(checkpointUrl, { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ taskId: input.request.taskId, requestDigest: permit.requestDigest, permitId: permit.permitId, event }) }, fetchImpl, 256);
    } : undefined;
  const heartbeat = new URL('/sba/v2/heartbeat', input.endpoint).href;
  let timer, finished = false, execution;
  async function pulse() {
    try {
      const bearer = await getIdentity();
      if (!finished) await readJson(heartbeat, { method:'POST', headers:{ authorization:`Bearer ${bearer}`, 'content-type':'application/json' },
        body:JSON.stringify({ taskId:input.request.taskId, requestDigest:permit.requestDigest, permitId:permit.permitId }) },fetchImpl,256);
    } catch { /* Liveness is advisory; missing pulses become STALE_SUSPECTED, never a retry. */ }
    finally { if (!finished) timer=setTimeout(pulse,30000); }
  }
  if (checkpoint && permit.heartbeatEndpoint === heartbeat) timer=setTimeout(pulse,30000);
  try {
    execution = await execute({ checkout: checked.root, request: input.request, tempRoot: directory,
      environment: { ...environment, ...permit.secrets }, checkpoint, buildDirectory });
  } finally { finished=true; clearTimeout(timer); }
  onStage('receipt');
  if(input.request.schemaVersion===3 && execute===executeCheckout) {
    execution.result.diagnostics={...execution.result.diagnostics,runner:{checkoutMs,artifactsMs}};
  }
  const envelope = { schemaVersion: 1, runId: input.runId, runAttempt: 1, executorSha: input.executorSha,
    requestDigest: environment.SBA_REQUEST_SHA256, permitId: permit.permitId, result: execution.result };
  // 只上传确定的回执，不上传 checkout、输入、环境或应用原始日志。
  const output = join(temporary, 'sba-receipt'); await mkdir(output);
  await writeFile(join(output, 'receipt.json'), JSON.stringify(envelope), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  const expectedCallback = new URL('/sba/v2/receipt', input.endpoint).href;
  if (permit.receiptEndpoint === expectedCallback) {
    try {
      const freshToken = await getIdentity(true);
      await readJson(expectedCallback, { method: 'POST', headers: { authorization: `Bearer ${freshToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ taskId: input.request.taskId, envelope }) }, fetchImpl);
    } catch { /* 回调失败不覆盖本地认证回执；仍由上传的 artifact 与控制面核对兜底。 */ }
  }
  return envelope;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let stage = 'platform';
  try { if (!['win32', 'linux'].includes(process.platform)) reject(); await runSbaWorkflow({ onStage: value => { stage = value; },
    onSourceFailure: value => console.error(`SBA_SOURCE_DIAGNOSTIC ${JSON.stringify(value)}`) }); }
  // 只输出代码内的固定阶段名，不输出异常、Git/应用日志、输入或环境。
  catch { console.error(`SBA_WORKFLOW_UNCONFIRMED stage=${stage}`); process.exitCode = 1; }
}
