import assert from 'node:assert/strict';
import { fakeToken } from './connections-fixture.mjs';

const rule = {repository:'owner/repo',repositoryId:2,workflowId:314,workflowBlobSha:'d'.repeat(40)};
export const preflightBindings = {SBA_PREFLIGHT_POLICY:JSON.stringify({mode:'required',repositories:[rule]})};
export function mockPreflight(state) {
  const prior=state.provider, repo={id:2,full_name:'owner/repo'};
  const proof={id:1234,conclusion:'success',created_at:new Date(Date.now()-60000).toISOString().replace(/\.\d{3}Z$/,'Z')};
  const root='/repos/owner/repo/', trees=root+'git/trees/';
  state.provider=async(request,context)=>{
    const url=new URL(request.url), path=url.pathname, sha=path.split('/').at(-1);
    if(path===trees+sha && ['1','5'].some(n=>sha===n.repeat(40))){
      const data=await (await prior(request,context)).json();
      data.tree.push({path:'.github',mode:'040000',type:'tree',sha:'9'.repeat(40)});
      return Response.json(data);
    }
    if(path===trees+'9'.repeat(40))return Response.json({sha,truncated:false,tree:[{path:'workflows',type:'tree',mode:'040000',sha:'a'.repeat(40)}]});
    if(path===trees+'a'.repeat(40))return Response.json({sha,truncated:false,tree:[{path:'sba-preflight.yml',type:'blob',mode:state.workflowMode??'100644',sha:rule.workflowBlobSha}]});
    if(path===root+'actions/workflows/314/runs'){
      assert.equal(request.method,'GET');assert.equal(request.headers.get('authorization'),'Bearer '+fakeToken);
      const head_sha=url.searchParams.get('head_sha');assert.match(head_sha,/^[bc]{40}$/);
      assert.equal(url.search,`?head_sha=${head_sha}&event=workflow_dispatch&per_page=1`);
      const runs=state.missingProof?[]:[{repository:repo,head_repository:repo,workflow_id:314,head_sha,run_attempt:1,
        path:'.github/workflows/sba-preflight.yml',event:'workflow_dispatch',pull_requests:[],status:'completed',...proof}];
      return Response.json({total_count:runs.length,workflow_runs:runs});
    }
    return prior(request,context);
  };
  return proof;
}
