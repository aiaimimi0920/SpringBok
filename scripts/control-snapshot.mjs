import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { openManagementClient } from '../src/management-client.mjs';
import { validateSnapshot, maxSnapshotBytes } from '../src/control-snapshot.mjs';

const magic = Buffer.from('SBKIDX01');
const overhead = magic.length + 12 + 16;
function keyBytes(key) {
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw new Error('invalid snapshot key');
  return Buffer.from(key, 'hex');
}

export function sealSnapshot(snapshot, owner, key) {
  const data = JSON.stringify(validateSnapshot(snapshot, owner));
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', keyBytes(key), iv);
  cipher.setAAD(Buffer.concat([magic, Buffer.from(owner)]));
  const ciphertext = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
  return Buffer.concat([magic, iv, cipher.getAuthTag(), ciphertext]);
}

export function openSnapshot(bytes, owner, key) {
  if (!Buffer.isBuffer(bytes) || bytes.length <= overhead || bytes.length > maxSnapshotBytes + overhead ||
      !bytes.subarray(0, magic.length).equals(magic) || !/^[a-f0-9]{64}$/.test(owner)) throw new Error('invalid snapshot envelope');
  const decipher = createDecipheriv('aes-256-gcm', keyBytes(key), bytes.subarray(magic.length, overhead - 16));
  decipher.setAAD(Buffer.concat([magic, Buffer.from(owner)]));
  decipher.setAuthTag(bytes.subarray(overhead - 16, overhead));
  const data = Buffer.concat([decipher.update(bytes.subarray(overhead)), decipher.final()]);
  return validateSnapshot(JSON.parse(data.toString('utf8')), owner);
}

export async function snapshotCommand([action, file, ...extra], env, options) {
  const { SBA_OWNER_ID: owner, SPRINGBOK_SNAPSHOT_KEY: key } = env;
  if (!file || extra.length || !['export', 'verify'].includes(action)) throw new Error('expected export|verify FILE');
  keyBytes(key);
  let bytes;
  if (action === 'export') {
    const client = await openManagementClient({ origin: env.SBA_API_ORIGIN, apiKey: env.SBA_MANAGEMENT_KEY, ownerId: owner }, options);
    if (!client.routes.GET.includes('/recovery-snapshot')) throw new Error('snapshot disabled');
    bytes = sealSnapshot(await client.get('/recovery-snapshot'), owner, key);
  }
  // Check, sync and verify the same open file, never resolve the path again.
  const handle = await open(file, bytes ? 'wx+' : 'r', 0o600);
  try {
    if (bytes) { await handle.writeFile(bytes); await handle.sync(); }
    const info = await handle.stat();
    if (!info.isFile() || info.size <= overhead || info.size > maxSnapshotBytes + overhead) throw new Error('invalid snapshot file');
    const data = Buffer.alloc(info.size + 1);
    let n = 0;
    while (n < data.length) {
      const { bytesRead } = await handle.read(data, n, data.length - n, n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    const saved = data.subarray(0, n);
    if (n !== info.size || (bytes && !saved.equals(bytes))) throw new Error('snapshot changed');
    const { vault, locks, startedAt, completedAt } = openSnapshot(saved, owner, key);
    return { startedAt, completedAt, connections: vault.connections.length, deployments: vault.deployments.length, scopes: locks.length };
  } finally {
    await handle.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(await snapshotCommand(process.argv.slice(2), process.env)); }
  catch { console.error('Snapshot export or verification failed; do not use an unverified file.'); process.exitCode = 1; }
}
