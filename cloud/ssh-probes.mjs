// Run inside the verified container, never against a host port that could be rebound.
// The expected key and optional retired key arrive via stdin, not exec arguments.
export const gatewayProbe = String.raw`
async function check() {
  const [current, retired] = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  if (!current || process.env.GATEWAY_API_KEY !== current) throw new Error();
  const rejected = retired ?? require('node:crypto').randomUUID();
  const requests = [[null, 401], [current, 200], [rejected, 401]];
  for (const [key, expected] of requests) {
    const result = await fetch('http://127.0.0.1:4200/v1/models', {
      redirect:'error', signal:AbortSignal.timeout(3500), headers:key ? { authorization:'Bearer '+key } : {},
    });
    await result.body?.cancel();
    if (result.status !== expected) throw new Error();
  }
  process.stdout.write('verified');
}
check().catch(() => process.exit(1));
`;

// Check the configured origin and actual management readiness using only container-local HTTP.
export const publicOriginProbe = String.raw`
const expected = require('node:fs').readFileSync(0,'utf8');
async function check() {
  if (process.env.GATEWAY_PUBLIC_BASE_URL !== expected || !process.env.GATEWAY_MANAGEMENT_TOKEN) throw new Error();
  const response = await fetch('http://127.0.0.1:4200/v1/internal/gateway/readiness', {
    redirect:'error', signal:AbortSignal.timeout(5000), headers:{authorization:'Bearer '+process.env.GATEWAY_MANAGEMENT_TOKEN}
  });
  if (!response.ok) throw new Error();
  const {readiness} = await response.json();
  if (readiness?.ok !== true || readiness?.checks?.publicBaseUrl !== true) throw new Error();
  process.stdout.write('verified');
}
check().catch(() => process.exit(1));
`;

// Fixed, read-only snapshot of the managed Gateway object volume. No paths or
// credential contents are returned. Reject unexpected aliases and symlinks.
export const storageProbe = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const mode = fs.readFileSync(0,'utf8');
if (!['before','after'].includes(mode)) throw new Error();
const driver = process.env.AI_GATEWAY_OBJECT_STORAGE_DRIVER;
const root = process.env.AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR;
if (process.env.OBJECT_STORAGE_DRIVER || process.env.OBJECT_STORAGE_LOCAL_DIR ||
    process.env.CREDENTIAL_OBJECT_STORAGE_LOCAL_DIR) throw new Error();
const configured = driver === 'local' && root === '/data/objects';
if (mode === 'after' ? !configured : !(configured || (!driver && !root))) throw new Error();
let count = 0, bytes = 0, directories = 0;
const hash = crypto.createHash('sha256');
function walk(base, rel = '', old = false) {
  const full = path.join(base, rel);
  let stat;
  try { stat = fs.lstatSync(full); } catch (e) { if (e.code === 'ENOENT' && !rel) return; throw e; }
  if (stat.isSymbolicLink()) throw new Error();
  if (stat.isDirectory()) {
    if (++directories > 4096 || rel.split(path.sep).length > 32) throw new Error();
    for (const name of fs.readdirSync(full).sort()) walk(base, path.join(rel,name),old);
  } else {
    if (old || !stat.isFile() || ++count > 4096 || (bytes += stat.size) > 64*1024*1024) throw new Error();
    const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const actual = fs.fstatSync(fd);
      if (!actual.isFile() || actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size) throw new Error();
      hash.update(JSON.stringify([rel,stat.size]));
      const chunk = Buffer.alloc(Math.min(65536, stat.size + 1));
      let left = stat.size;
      while (left) {
        const n = fs.readSync(fd,chunk,0,Math.min(chunk.length,left),null);
        if (!n) throw new Error();
        hash.update(chunk.subarray(0,n)); left -= n;
      }
      if (fs.readSync(fd,chunk,0,1,null) || fs.fstatSync(fd).mtimeMs !== actual.mtimeMs) throw new Error();
    } finally { fs.closeSync(fd); }
  }
}
if (!configured) {
  // Do not discard any objects still in the old container filesystem.
  if (process.cwd() !== '/app') throw new Error();
  walk('/app/.runtime/ai-gateway-objects','',true);
}
if (!fs.lstatSync('/data').isDirectory()) throw new Error();
walk('/data/objects');
process.stdout.write(JSON.stringify({ count, digest:hash.digest('hex') }));
`;
