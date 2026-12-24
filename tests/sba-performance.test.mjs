import assert from 'node:assert/strict';
import test from 'node:test';
import { performanceSample,performanceReport,readTiming } from '../cloud/performance.mjs';

test('deployment window isolates projects, skips missing measurements and reports partial coverage',async()=>{
  let active=0,peak=0;
  const tasks=Array.from({length:32},(_,taskId)=>({taskId}));
  const report=await performanceReport({tasks,available:54},async i=>{
    peak=Math.max(peak,++active);await new Promise(r=>setImmediate(r));active--;
    if(i===0)throw Error('private');
    const request={repository:i===1?'TEAM/App':'team/app',applicationId:i===31?'second':'edge',
      action:i<4?'recover':i<8?'deploy':'update',context:{mode:'retry'}};
    const status=i===4?'failed':i===5?'unknown':'succeeded';
    const job={request,status,permitId:i!==1,errorCode:i===4?'FIRST_FAILURE':null,
      result:{diagnostics:{runner:{checkoutMs:i,artifactsMs:null},stages:[{id:'ignored',durationMs:0,status:'skipped'}]}}};
    return performanceSample(job,{totalMs:i===5?null:i*10,hits:0,lookups:0},{previewOf:i===30},i===6?[{}]:[]);
  });
  assert.equal(peak,4);
  const {projects,...window}=report;
  assert.deepEqual(window,{scanned:32,available:54,included:30,unavailable:1});
  assert.equal(projects.length,2);
  const [edge,second]=projects;
  assert.equal(second.p50,310);
  assert.equal(edge.measured,25);assert.equal(edge.p50,170);assert.equal(edge.p95,280);
  assert.equal(edge.first,4);assert.equal(edge.firstSuccess,1);
  assert.equal(edge.lastFailure,'FIRST_FAILURE');assert.equal(edge.retries,2);
  assert.equal(edge.recoveryMs,20);assert.equal(edge.recovered,3);
  assert.deepEqual(edge.stages,[{id:'Runner / checkout',count:26,meanMs:17}]);
  assert.ok(!JSON.stringify(report).includes('private'));
});

test('legacy records have no fabricated timing; recovered receipts use the observation clock',()=>{
  const sql={exec:()=>({toArray:()=>[]})},job={submittedAt:200,result:{}};
  assert.equal(readTiming(sql,job).totalMs,null);
  assert.equal(readTiming(sql,job,199).totalMs,null);
  assert.equal(readTiming(sql,job,245).totalMs,45);
});
