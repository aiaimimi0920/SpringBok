import { join } from 'node:path';
import { opendir, writeFile } from 'node:fs/promises';
import { maxCheckpoints, validateCheckpoint } from './checkpoint.mjs';

// One fixed filename per sequence. No application-controlled URLs, paths or headers.
// The application must wait for the acknowledgement before the next side effect.
export function checkpointMailbox(directory, readRegular, send) {
  const prior = [];
  let timer, pending, closed = false, failed = false;
  async function next() {
    const sequence = prior.length + 1;
    let text;
    try { text = await readRegular(join(directory, `checkpoint-${sequence}.json`), 1536); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const event = validateCheckpoint(JSON.parse(text), prior);
    if (closed) return;
    const ack = await send(event);
    if (closed || ack?.sequence !== sequence) throw new Error('SBA_CHECKPOINT_UNCONFIRMED');
    prior.push(event);
    await writeFile(join(directory, `checkpoint-${sequence}.ack`), '', { flag: 'wx', mode: 0o600 });
  }
  function schedule() {
    if (closed || failed || prior.length >= maxCheckpoints || ['failed', 'unknown'].includes(prior.at(-1)?.status)) return;
    timer = setTimeout(() => {
      pending = next().catch(() => { failed = true; }).finally(schedule);
    }, 250);
  }
  schedule();
  return async () => {
    closed = true;
    clearTimeout(timer);
    await pending;
    // A fast exit can precede the first poll. Never accept a positive result with an
    // unacknowledged intent, even when the child did not wait as required.
    if (failed || (prior.length && prior.at(-1).status !== 'succeeded')) return false;
    const known = new Set(prior.flatMap(({sequence}) => [`checkpoint-${sequence}.json`, `checkpoint-${sequence}.ack`]));
    try {
      for await (const file of await opendir(directory)) {
        if (!file.isFile() || !known.delete(file.name)) return false;
      }
    } catch { return false; }
    return known.size === 0;
  };
}
