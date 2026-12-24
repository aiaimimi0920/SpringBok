import { exact } from './protocol.mjs';
import { isUuid } from './catalog-contract.mjs';
import { checkVps as need, same } from './vps-contract.mjs';
import { openToken, sealToken } from './connections-crypto.mjs';
import { generateKey } from './ssh-client.mjs';

export function initialize(vault, owner) {
  vault.guard(owner);
  need(vault.env.ENABLE_ADMIN === 'yes' && vault.env.ENABLE_SSH_PUSH === 'yes');
  const sql = vault.ctx.storage.sql;
  const tables = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ssh_hosts','ssh_tasks')").toArray();
  if (!tables.length) {
    sql.exec('CREATE TABLE ssh_hosts (id TEXT PRIMARY KEY, meta TEXT NOT NULL, sealed TEXT NOT NULL)');
    sql.exec('CREATE TABLE ssh_tasks (id TEXT PRIMARY KEY, slot TEXT NOT NULL, plan TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, sealed TEXT)');
    sql.exec('CREATE INDEX ssh_slot ON ssh_tasks(slot)');
  } else need(tables.length === 2);
  return sql;
}

const endpoint = ({ host, port, username, fingerprint }) => {
  need(typeof host === 'string' && host.length <= 253 && /^[a-z0-9.-]+$/.test(host) &&
    host.includes('.') && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    new URL('https://' + host).hostname === host && !host.endsWith('.localhost'));
  if (/^[0-9.]+$/.test(host)) {
    const [a,b] = host.split('.').map(Number);
    need(a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 169 && b === 254) && !(a === 192 && b === 168) &&
      !(a === 172 && b >= 16 && b <= 31) && !(a === 100 && b >= 64 && b <= 127));
  }
  need(Number.isInteger(port) && port > 0 && port <= 65535 && port !== 25);
  need(typeof username === 'string' && /^[a-z_][a-z0-9_-]{0,31}$/.test(username) && username !== 'root');
  need(typeof fingerprint === 'string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint));
  return { host, port, username, fingerprint };
};
const binding = row => ({ id: row.id, provider: 'ssh', target: JSON.stringify(endpoint(row)) });
export function hostRow(sql, id) {
  need(isUuid(id));
  const record = sql.exec('SELECT * FROM ssh_hosts WHERE id=?', id).toArray()[0];
  const meta = JSON.parse(record.meta);
  need(meta.id === id && Number.isSafeInteger(meta.revision) && meta.revision > 0);
  endpoint(meta);
  return { meta, sealed: record.sealed };
}
export async function unlock(vault, owner, row) {
  return JSON.parse(await openToken(vault.env.CONNECTIONS_ENCRYPTION_KEY, owner, binding(row.meta), row.sealed));
}
export function hosts(sql) {
  return sql.exec('SELECT id FROM ssh_hosts ORDER BY rowid').toArray().map(({ id }) => hostRow(sql, id).meta);
}
function secret(value) {
  exact(value, ['privateKey', 'passphrase']);
  need(typeof value.privateKey === 'string' && value.privateKey.length <= 12000 &&
    /^-----BEGIN (?:OPENSSH |EC |RSA )?PRIVATE KEY-----/.test(value.privateKey) &&
    typeof value.passphrase === 'string' && value.passphrase.length <= 256);
  return value;
}

export async function changeHost(vault, owner, sql, op, input, execute) {
  const adding = ['add','generate'].includes(op);
  exact(input, [...(adding ? ['name','host','port','username','fingerprint'] : ['id','revision']),
    ...(['rotate','add'].includes(op) ? ['credential'] : [])]);
  if (adding) need(typeof input.name === 'string' && /^[\p{L}\p{N} ._-]{1,48}$/u.test(input.name) && input.name.trim() === input.name);
  const prior = adding ? null : hostRow(sql, input.id);
  const meta = adding ? { id: crypto.randomUUID(), name: input.name, ...endpoint(input), revision: 1, publicKey: null }
    : { ...prior.meta, revision: prior.meta.revision + 1 };
  if (prior) need(prior.meta.revision === input.revision);
  let sealed = prior?.sealed;
  if (op === 'disable') meta.status = 'disabled';
  else {
    let credential;
    if (op === 'generate') {
      const key = await generateKey(); meta.publicKey = key.publicKey;
      credential = { privateKey: key.privateKey, passphrase: '' }; meta.status = 'pending';
    } else {
      credential = op === 'verify' ? await unlock(vault, owner, prior) : secret(input.credential);
      if (op === 'rotate') meta.publicKey = null;
      const ready = (await execute(meta, credential, { mode: 'probe' })).status === 'ready';
      need(ready || op === 'verify');
      meta.status = ready ? 'ready' : 'failed';
    }
    sealed = await sealToken(vault.env.CONNECTIONS_ENCRYPTION_KEY, owner, binding(meta), JSON.stringify(credential));
  }
  vault.ctx.storage.transactionSync(() => {
    if (prior) {
      need(same(prior, hostRow(sql, meta.id)));
      need(!sql.exec("SELECT 1 FROM ssh_tasks WHERE json_extract(plan,'$.connection')=? AND status IN ('queued','running','executing') LIMIT 1", meta.id).toArray().length);
      sql.exec('UPDATE ssh_hosts SET meta=?,sealed=? WHERE id=?', JSON.stringify(meta), sealed, meta.id);
    } else {
      const all = hosts(sql);
      need(all.length < 32 && !all.some(row => row.host === meta.host && row.port === meta.port && row.username === meta.username));
      sql.exec('INSERT INTO ssh_hosts VALUES(?,?,?)', meta.id, JSON.stringify(meta), sealed);
    }
  });
  return meta;
}
