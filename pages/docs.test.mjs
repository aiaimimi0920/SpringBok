import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { build, renderMarkdown, safeHref, readPublicFile } from './build.mjs';
import { checkExample, root, exampleRoot } from './check-example.mjs';
import { validateManifest, validateRequest, validateResult } from '../src/sba/contract.mjs';
import { deploymentDeclaration, automaticConfiguration } from '../cloud/deployment-contract.mjs';
const json = async path => JSON.parse(await readFile(resolve(root, path), 'utf8'));
const temporary = () => mkdtemp(join(process.env.DOCS_TEST_TMP || tmpdir(), 'springbok-docs-'));

test('public source reader uses a regular open file and rejects linked source directories', async () => {
  const base = await temporary(), target = join(base,'public.md'), link = join(base,'linked');
  await writeFile(target,'# Public\n','utf8');
  assert.equal(await readPublicFile(target),'# Public\n');
  await symlink(base,link,process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readPublicFile(join(link,'public.md')),/Symlink source rejected/);
  await assert.rejects(readPublicFile(base),/regular file/);
});

test('example uses actual v3/v2 contracts without claiming deployment', async () => {
  assert.deepEqual(await checkExample(), {application:'demo-service',manifest:3,deployment:2,execution:false});
  const m = await json('ai-docs/examples/minimal/.sba/manifest.json');
  const d = await json('ai-docs/examples/minimal/.sba/deployment.json');
  assert.throws(() => validateManifest({...m, capabilities:[]}));
  const missing = structuredClone(m); delete missing.actions.preview;
  assert.throws(() => validateManifest(missing));
  const invalid = structuredClone(d); delete invalid.fields[0].template;
  assert.throws(() => deploymentDeclaration(invalid));
  const r = validateRequest(await json('ai-docs/examples/minimal/request.json'),m);
  assert.deepEqual(automaticConfiguration(d, {'server.url':'https://demo.example.com'}, {}, {runtime:{accountId:'0'.repeat(32)}}, 'demo'),r.configuration);
});

test('renderer escapes HTML and code, rejects unsafe links and malformed Markdown', () => {
  const linkMap = new Map([['integration.md', 'quickstart']]);
  const result = renderMarkdown('# Title\n\n<script>alert(1)</script>\nsecond line\n\n```html\n<img src=x onerror=x>\n```\n\n## `More`\n\n| key | pattern |\n| --- | --- |\n| ext | `ps1\\|mjs` |\n\n[Link](files.md#section-2) [Guide](integration.md#section-1)', linkMap);
  assert.ok(!result.html.includes('<script>')); assert.ok(result.html.includes('&lt;img'));
  assert.equal((result.html.match(/<p>/g) || []).length, 2, 'consecutive paragraph lines join into one <p>');
  assert.match(result.html,/href="files\.html#section-2"/);
  assert.match(result.html,/href="quickstart\.html#section-1"/);
  assert.match(result.html,/<code>ps1\|mjs<\/code>/);
  assert.deepEqual(result.toc,[{id:'section-2',title:'More',level:2}]);
  for (const url of ['javascript:alert(1)','//evil.example','../private.json','http://example.com']) assert.throws(()=>safeHref(url));
  assert.throws(()=>renderMarkdown('# T\n```json\n{}')); assert.throws(()=>renderMarkdown('# T\n# Second'));
  assert.throws(()=>renderMarkdown('# T\n| a | b |\n| --- | --- |\n| one |'));
  for (const heading of ['## ', '###   ']) assert.throws(()=>renderMarkdown('# T\n'+heading), /Empty Markdown heading/);
});

test('public output is allowlisted and links work at a GitHub project subpath', async () => {
  const out = await temporary(), names = await build(out);
  const forbidden = new RegExp(['<script', 'src="https:', 'href="\\/', Buffer.from('dm1qY3Y2NjZAZ21haWw=', 'base64').toString('utf8'), Buffer.from('eWFtaXl1LmNvbQ==', 'base64').toString('utf8'), 'dc-28f170', 'vault-backup'].join('|'));
  assert.equal(names.length,13);
  assert.deepEqual((await readdir(out)).sort(),[...names,'style.css','.nojekyll'].sort());
  for (const name of names) {
    const html = await readFile(join(out,name),'utf8');
    assert.equal((html.match(/<h1 /g)||[]).length,1); assert.equal((html.match(/aria-current="page"/g)||[]).length,1);
    assert.match(html,/<html lang="zh-CN">/); assert.match(html,/href="#main"/);
    assert.doesNotMatch(html,forbidden);
    for (const [,link] of html.matchAll(/href="([^"]+)"/g)) {
      const url = new URL(link, 'https://example.github.io/SpringBok/' + name);
      if (url.origin === 'https://example.github.io') {
        assert.ok(url.pathname.startsWith('/SpringBok/'));
        if (link.startsWith('#')) assert.ok(html.includes(`id="${link.slice(1)}"`));
        else assert.ok(names.includes(url.pathname.split('/').at(-1)) || link === 'style.css');
      }
    }
  }
  const example = await readFile(join(out,'example.html'),'utf8');
  assert.match(example,/EXAMPLE_NOT_IMPLEMENTED/); assert.match(example,/destroy-preview/); assert.doesNotMatch(example,/\{\{example:/);
  await assert.rejects(build(out),/Output must be empty/); await assert.rejects(build(root),/repository sources/);
  await assert.rejects(build(resolve(root,'ai-docs')),/repository sources/);
});

test('both audiences share references and tested examples', async () => {
  const site = await json('pages/site.json');
  for (const id of ['api','management-api','files','manifest','deployment','cloud-suite','lifecycle','vps','validation']) assert.equal(site.pages.find(p=>p.id===id).source,`ai-docs/${id}.md`);
  const vps = await readFile(resolve(root, 'ai-docs/vps.md'), 'utf8');
  for (const text of ['ENABLE_SSH_PUSH', 'springbok.ssh.json', 'VPS_HTTP_APPS', '不扫描、导入、接管', 'gateway-standalone', '核对原任务']) assert.ok(vps.includes(text), text);
  for (const text of ['ENABLE_VPS_DEPLOYMENTS', 'springbok.vps.json', 'node-vps.mjs', 'unknown', 'composeFile', '不代表线上已启用']) assert.ok(vps.includes(text), text);
  const management = await readFile(resolve(root, 'ai-docs/management-api.md'), 'utf8');
  for (const key of ['healthCheck: true', 'checks.blocked', 'confirmation: null', "writeAccess: 'untested'", 'artifacts', 'mismatch']) assert.ok(management.includes(key), key);
  for (const key of ['/deployments/queue-list', '/deployments/queue-cancel', 'maxWaitSeconds: 900', 'queuedAt', 'deadline']) assert.ok(management.includes(key), key);
  for (const text of ['SBA_MANAGEMENT_API', 'proofKey', '"expiresAt": null', '永久授权', '24 小时', 'sbm_', 'openManagementClient', '/api/v1/admin/session',
    'acceptUnverifiedReferences', 'prepareEnrollment', 'delete-reconcile', '不代表线上已启用']) assert.ok(management.includes(text), text);
  const api = await readFile(resolve(root, 'ai-docs/api.md'), 'utf8');
  for (const text of ['sshTargets','capabilities.sshCompose','/api/v1/ssh/services','POST versions','POST reconcile','POST verify','previousTaskId','sourceCommit']) assert.ok(api.includes(text),text);
  const validation = await readFile(resolve(root, 'ai-docs/validation.md'), 'utf8');
  for (const guide of [management, api]) for (const field of ['lane.status', 'lane.taskIds', 'not-held', 'unknown']) assert.ok(guide.includes(field), field);
  for (const label of ['恢复候选', '待验证', '通道占用']) assert.ok(validation.includes(label), label);
  for (const field of ['job.status', 'verification.status', 'deployed-unverified', 'dispatch-unknown']) assert.ok(validation.includes(field), field);
  for (const guide of [management, api, validation]) for (const name of ['account-lane-busy', 'reservation', 'not-attempted', 'recorded', 'blockingTaskIds']) assert.ok(guide.includes(name), name);
  assert.ok(management.includes("state.status ?? state.job?.status ?? 'unknown'"));
  for (const text of ['SBA_API_ORIGIN', 'SBA_DEPLOYMENT_API', 'ownerActor', 'keySha256', 'issuedAt', 'expiresAt: null', '永久 key', '交给其他 AI', 'executionEnabled', '/api/v1/session', 'x-csrf-token', '不代表线上已启用']) assert.ok(api.includes(text), text);
  for (const file of ['manifest','deployment']) {
    const value = await json(`ai-docs/examples/minimal/.sba/${file}.json`), text = await readFile(resolve(root,`ai-docs/${file}.md`),'utf8');
    for (const key of Object.keys(value)) assert.ok(text.includes(key),key);
  }
  const runtime = await readFile(resolve(root, 'ai-docs/manifest.md'), 'utf8');
  for (const text of ['windows-2025', 'ubuntu-24.04', '7.6.9', '不能混用', '不允许改变 runtime']) assert.ok(runtime.includes(text), text);
  const lifecycle = await readFile(resolve(root,'ai-docs/lifecycle.md'),'utf8');
  const deployment = await readFile(resolve(root,'ai-docs/deployment.md'),'utf8');
  for (const text of ['email-routing', 'workerPath', 'Zone Settings Read', 'delete-unknown', '1000']) assert.ok(deployment.includes(text), text);
  for (const text of ['source.resources', 'email-routing', 'destroy-preview', '置 null']) assert.ok(lifecycle.includes(text), text);
  for (const name of ['backup-created','data-preserved','snapshot-copied','migration-verified','source-unchanged','side-effects-isolated','repair-completed','unchanged-resources-verified','service-ready']) assert.ok(lifecycle.includes(name));
  const entry = await readFile(resolve(exampleRoot,'.sba/springbok.ps1'),'utf8');
  assert.match(entry,/status = 'failed'/); assert.doesNotMatch(entry,/Invoke-WebRequest|Invoke-RestMethod|SBA_EXECUTE|CLOUDFLARE_API_TOKEN|status = 'succeeded'/);
});

test('native PowerShell skeleton returns a valid failed result without cloud execution', {skip:process.platform !== 'win32'}, async () => {
  const dir = await temporary(), result = join(dir,'result.json');
  const run = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-File',resolve(exampleRoot,'.sba/springbok.ps1'),'-RequestPath',resolve(exampleRoot,'request.json'),'-ResultPath',result],{encoding:'utf8',timeout:15000});
  assert.equal(run.status,0,run.stderr);
  const value = validateResult(JSON.parse(await readFile(result,'utf8')),await json('ai-docs/examples/minimal/request.json'));
  assert.equal(value.status,'failed'); assert.equal(value.errorCode,'EXAMPLE_NOT_IMPLEMENTED'); assert.equal(run.stdout.trim(),'');
});
