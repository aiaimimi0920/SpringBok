// Private service only. The operator selects the bucket/key and supplies business
// verification. Never accept a bucket, key or a raw conditional header from callers.
import { canonicalSba, requireSba, sbaDigest } from '../cloud/sba-control.mjs';

export function writerAdapter({ bucket, key, instanceId, repository, observe }) {
  return async request => {
    try {
      requireSba(request.method === 'POST' && ['https://engine.invalid/inspect','https://engine.invalid/transfer'].includes(request.url));
      const {nonce,binding,input} = await request.json();
      requireSba(typeof nonce === 'string' && binding === await sbaDigest(input) && input.repository === repository);
      const transfer = request.url.endsWith('/transfer'), context = transfer ? input.context : input.parent;
      requireSba(context.instanceId === instanceId && /^dc-[a-f0-9]{32}$/.test(context.parentTaskId));
      const row = await bucket.get(key);
      requireSba(row && row.size <= 65536 && row.etag && row.version);
      const state = await row.json();
      requireSba(state.instanceId === instanceId && Number.isSafeInteger(state.generation) && state.generation >= 0 &&
        state.generation < Number.MAX_SAFE_INTEGER && [context.parentTaskId,null].includes(state.writer));
      const version = object => sbaDigest([object.version,object.etag]);
      const lockDigest = await version(row);
      const proof = await observe(input,structuredClone(state));
      const reply = output => Response.json({nonce,binding,output});
      if (!transfer) return reply({...proof,lockDigest,writer:state.writer});
      const {instanceId:id,parentTaskId,parentRunId,requestDigest,resultDigest,journalDigest,inventoryDigest} = context;
      const parent = {instanceId:id,parentTaskId,parentRunId,requestDigest,resultDigest,journalDigest,inventoryDigest};
      requireSba(lockDigest === context.lockDigest && proof.quiescent === true &&
        context.evidenceDigest === await sbaDigest({parent,observation:{...proof,lockDigest,writer:state.writer}}) &&
        canonicalSba(proof.versions) === canonicalSba(context.versions) && /^dc-[a-f0-9]{32}$/.test(input.taskId) && input.taskId !== parentTaskId);
      const next = await bucket.put(key,JSON.stringify({...state,writer:input.taskId,generation:state.generation+1}),
        { onlyIf:{etagMatches:row.etag} });
      requireSba(next?.version && next.etag);
      return reply({writer:input.taskId,priorDigest:lockDigest,lockDigest:await version(next)});
    } catch { return new Response(null,{status:409}); }
  };
}
