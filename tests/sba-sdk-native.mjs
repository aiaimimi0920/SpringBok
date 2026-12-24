import assert from 'node:assert/strict';
import { writeFile,readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { executeCheckout } from '../src/sba/runner.mjs';

// Exercise the same entrypoint on the two exact native executor profiles, not ubuntu-latest.
export async function exerciseNativeSDK({root,base,request,git},app) {
  await writeFile(join(root,'.sba','manifest.json'),JSON.stringify({...app,entrypoint:'entry.mjs'}));
  await writeFile(join(root,'.sba','entry.mjs'),`
    import {writeFile} from 'node:fs/promises';
    import {join} from 'node:path';
    const {runApplication}=await import(process.env.SBA_SDK);
    await runApplication({deploy:{steps:[{id:'publish',probe:()=>[{key:'target-0',versionDigest:'d'.repeat(64)}],
      run:async ctx=>{
        if(ctx.secret('DEPLOY_TOKEN')!=='test' || process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)throw Error();
        await writeFile(join(process.env.RUNNER_TEMP,'published'),ctx.operationId);
      }}],verify:()=>({checks:[{id:'ready',passed:true}]})}});
  `);
  git(['add','.sba']);
  git(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-m','test SDK']);
  const events=[];
  const run=await executeCheckout({checkout:root,request:{...request,sourceSha:git(['rev-parse','HEAD'])},tempRoot:base,
    environment:{...process.env,DEPLOY_TOKEN:'test',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'forbidden'},
    checkpoint:async event=>{events.push(event);return {sequence:event.sequence};}});
  assert.equal(run.result.status,'succeeded',JSON.stringify(run.result));
  assert.match(await readFile(join(run.directory,'published'),'utf8'),/^[0-9a-f]{64}$/);
  assert.deepEqual(events.map(e=>e.effects),['POSSIBLE','COMMITTED']);
}
