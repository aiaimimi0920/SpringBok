import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fetchBuilds } from '../scripts/sba-workflow.mjs';
import { hashBytes,prepareModules,validatePipeline,validateExecution } from '../src/sba/pipeline.mjs';
const h='a'.repeat(64), p={lockDigest:h,toolchainDigest:h,argumentsDigest:h,architecture:'portable',
  modules:['edge','web','tool','feed'].map(id=>({id,kind:id==='feed'?'data':'tool',version:'v1',compatibility:h,dependsOn:id==='feed'?['edge']:[]}))};

test('parallel preparation has a dependency barrier and drains rejected siblings',async()=>{
  validatePipeline(p);
  assert.throws(()=>validatePipeline({...p,modules:p.modules.toReversed()}));
  let active=0,peak=0,done=0;
  const prepare=async m=>{
    if(m.id==='feed')assert.equal(done,3);
    peak=Math.max(peak,++active);await new Promise(r=>setImmediate(r));active--;done++;
  };
  await prepareModules(p,[],prepare);assert.equal(peak,3);assert.equal(done,4);
  done=0;await assert.rejects(prepareModules(p,[],m=>{if(m.id==='web')throw Error('bad');return prepare(m);}));
  assert.equal(done,2);assert.equal(active,0);
});
test('runner verifies every byte before permit, no dynamic artifacts or skipped reads',async()=>{
  const data=Uint8Array.of(1,2),sha256=await hashBytes(data);
  const executionPlan={buildKey:h,runId:7,skip:['edge'],observationDigest:h,artifacts:p.modules.slice(0,3).map(({id})=>({id,sha256,size:2}))};
  validateExecution(p,executionPlan,'update');
  assert.throws(()=>validateExecution(p,{...executionPlan,skip:['feed']},'update'));
  assert.throws(()=>validateExecution(p,executionPlan,'deploy'));
  const seen=[];
  const get=bytes=>fetchBuilds({request:{taskId:'task',executionPlan},endpoint:'https://test.invalid/sba/v2/permit'},
    {pipeline:p},tmpdir(),h,async()=>'test',async(url,options)=>{
      assert.equal(url,'https://test.invalid/sba/v2/source');seen.push(JSON.parse(options.body).artifact);
      return new Response(bytes,{headers:{'content-type':'application/octet-stream'}});
    });
  const root=await get(data);assert.deepEqual(seen.sort(),['tool','web']);
  assert.deepEqual(new Uint8Array(await readFile(join(root,'module-tool'))),data);
  await assert.rejects(get(Uint8Array.of(2,1)));await assert.rejects(get(Uint8Array.of(1,2,3)));
});
