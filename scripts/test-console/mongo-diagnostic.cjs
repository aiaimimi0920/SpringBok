// Executed by mongosh --nodb. Only fixed category names and numeric fields leave
// tmpfs; raw messages, attributes, environment and credentials are never printed.
const fs = require('fs');
const categories = new Set(), ids = new Set();
const patterns = {
  ADDRESS_IN_USE: /Address already in use|EADDRINUSE/i,
  ADDRESS_UNAVAILABLE: /Cannot assign requested address|EADDRNOTAVAIL/i,
  PERMISSION: /Permission denied|Operation not permitted/i,
  UNIX_SOCKET: /unix domain socket|unlink.*socket/i,
  NO_SPACE: /No space left on device|out of space/i,
  LISTENER: /Failed to set up listener|Error setting up listener/i,
  BIND: /couldn't bind|failed to bind/i,
};
function readDiagnostic(path, limit, tail = false) {
  let fd;
  try { fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('invalid diagnostic file');
    if (!tail && stat.size > limit) return '';
    const bytes = Buffer.alloc(Math.min(stat.size, limit));
    const n = fs.readSync(fd, bytes, 0, bytes.length, stat.size - bytes.length);
    if (!tail && n !== stat.size) return '';
    return bytes.toString('utf8', 0, n);
  } finally { fs.closeSync(fd); }
}
let count = 0;
for (const path of ['/tmp/mongo-startup.log', '/data/db/docker-initdb.log']) {
  for (const line of readDiagnostic(path, 256 * 1024, true).split('\n')) {
    try {
      const value = JSON.parse(line);
      if (!['E', 'F'].includes(value.s)) continue;
      count++; if (Number.isSafeInteger(value.id)) ids.add(value.id);
      const text = JSON.stringify({ message: value.msg, attr: value.attr });
      for (const [name, pattern] of Object.entries(patterns)) if (pattern.test(text)) categories.add(name);
    } catch { /* Non-JSON lines are never echoed. */ }
  }
}
const status = readDiagnostic('/tmp/mongo-exit', 32).trim();
const exit = /^\d+$/.test(status) ? Number(status) : -1;
print(`Mongo diagnostic exit=${Number.isSafeInteger(exit) ? exit : -1} fatal_count=${count} categories=${[...categories].sort().join(',') || 'UNCLASSIFIED'} ids=${[...ids].slice(-12).join(',') || 'none'}`);
