import test from 'node:test';
import assert from 'node:assert/strict';
import { deploymentRule, preflightRule, verifyPreflight } from '../cloud/deployment-preflight.mjs';

const rule = {repository:'owner/repo',repositoryId:2,workflowId:314,workflowBlobSha:'d'.repeat(40)};
const sourceSha = 'b'.repeat(40), now = Date.parse('2026-03-03T12:00:00Z');
const repo = {id:2,full_name:'Owner/Repo'};
const run = {id:123,workflow_id:314,path:'.github/workflows/sba-preflight.yml',event:'workflow_dispatch',
  head_sha:sourceSha,repository:repo,head_repository:repo,run_attempt:1,pull_requests:[],status:'completed',
  conclusion:'success',created_at:'2026-03-03T11:00:00Z',display_title:'not forwarded'};
const verify = (patch,blob=rule.workflowBlobSha) => verifyPreflight(rule,sourceSha,
  {blob,runs:{total_count:3,workflow_runs:[{...run,...patch}]}},now);

test('preflight is operator-controlled and malformed entries cannot silently opt out',()=>{
  const read = (mode,repositories) => preflightRule(JSON.stringify({mode,repositories}),'OWNER/repo');
  assert.equal(preflightRule(undefined,'owner/repo'),null);
  assert.deepEqual(read('required',[rule]),rule);
  const other = {...rule,repository:'owner/other'};
  assert.equal(read('selected',[other]),null);
  assert.throws(()=>read('required',[other]),/preflight-policy-invalid/);
  for(const raw of [null,'','{','[]',JSON.stringify({mode:'off',repositories:[rule]})])
    assert.throws(()=>preflightRule(raw,rule.repository),/preflight-policy-invalid/);
  for(const entries of [[],[rule,other],[rule,{...rule,repository:'Owner/Repo',repositoryId:3}],
    ...[{repository:'a/..'},{workflowId:'1'},{repositoryId:0},{workflowBlobSha:sourceSha.toUpperCase()},{extra:true}].map(p=>[{...rule,...p}])])
    assert.throws(()=>read('selected',entries),/preflight-policy-invalid/);
});
test('selected pilot cannot relax required policy or move pipeline deployments outside its environment',()=>{
  const policy=(environment,mode='selected')=>JSON.stringify({mode,repositories:[{...rule,environment}]});
  const app={repository:rule.repository,manifest:{}},raw=policy('pilot');
  assert.equal(deploymentRule(raw,app,'pilot').workflowId,rule.workflowId);
  assert.equal(deploymentRule(raw,app,'pilot-other'),null);
  assert.throws(()=>deploymentRule(raw,app));
  for(const value of [null,'','*','PILOT',['pilot'],'a'.repeat(64)])
    assert.throws(()=>preflightRule(policy(value),'other/app'),/preflight-policy-invalid/);
  assert.throws(()=>preflightRule(policy('pilot','required'),app.repository),/preflight-policy-invalid/);
  app.manifest.pipeline={};
  assert.throws(()=>deploymentRule(raw,app,'prod'),/preflight-required/);
  assert.equal(deploymentRule(raw,app,'pilot').environment,'pilot');
  const full={...rule,moduleMode:'full'};
  for(const entry of [full,{...full,environments:['pilot']},{...full,environment:'pilot',moduleMode:'auto'},
    {...full,environment:'pilot',moduleMode:null},{...full,environment:'pilot',environments:['pilot']}])
    assert.throws(()=>preflightRule(JSON.stringify({mode:'selected',repositories:[entry]}),app.repository),/preflight-policy-invalid/);
});
test('only a fresh exact dispatch is evidence; never expose provider text',()=>{
  assert.deepEqual(verify({}),{repositoryId:2,workflowId:314,workflowBlobSha:rule.workflowBlobSha,sourceSha,runId:123,createdAt:now-3600000});
  assert.throws(()=>verify({},sourceSha),/preflight-workflow-mismatch/);
  for(const patch of [{id:0},{workflow_id:7},{path:'validate.yml'},{event:'push'},{head_sha:'a'.repeat(40)},
    {run_attempt:2},{repository:{...repo,id:9}},{head_repository:{...repo,full_name:'fork/repo'}},{pull_requests:[{}]}])
    assert.throws(()=>verify(patch),/preflight-workflow-mismatch/);
  for(const patch of [{status:'in_progress'},{conclusion:'failure'},{conclusion:'skipped'}])
    assert.throws(()=>verify(patch),/preflight-not-passed/);
  for(const created_at of [null,'2026-03-03T12:00:01Z','2026-03-02T11:59:59Z','2026-02-31T11:00:00Z'])
    assert.throws(()=>verify({created_at}),/preflight-expired/);
  for(const runs of [null,{workflow_runs:[],total_count:0},{workflow_runs:[run,run],total_count:2}])
    assert.throws(()=>verifyPreflight(rule,sourceSha,{blob:rule.workflowBlobSha,runs},now),/preflight-required/);
});
test('selected environments are exact, bounded, and cannot mix with a singleton',()=>{
  const raw=(environments,extra={},mode='selected')=>JSON.stringify({mode,repositories:[{...rule,environments,...extra}]});
  const app={repository:rule.repository,manifest:{pipeline:{}}};
  const valid=raw(['pilot','prod']);
  for(const env of ['pilot','prod']) assert.equal(deploymentRule(valid,app,env).repositoryId,2);
  assert.throws(()=>deploymentRule(valid,app,'prod-next'),/preflight-required/);
  for(const value of [[],null,'pilot',['pilot','pilot'],['*'],['prod','A'],Array.from({length:33},(_,i)=>'x'+i)])
    assert.throws(()=>deploymentRule(raw(value),app,'pilot'),/policy-invalid/);
  for(const policy of [raw(['prod'],{environment:'prod'}),raw(['prod'],{},'required')])
    assert.throws(()=>deploymentRule(policy,app,'prod'),/policy-invalid/);
});
