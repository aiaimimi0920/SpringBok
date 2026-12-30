import { ownerId } from './connections-contract.mjs';
import { checkVps as need } from './vps-contract.mjs';

// Separate alarm, same namespace. Only the owner key travels to the timer. The original
// vault remains authoritative for the queue, credentials and queued -> running CAS.
const timerId = (env, owner) => env.CONNECTIONS.idFromName(`ssh-wake/v1/${ownerId(owner)}`);
const vaultId = (env, owner) => env.CONNECTIONS.idFromName(`connections/v1/${ownerId(owner)}`);
const exists = (sql, table) => sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table).toArray().length;

export function scheduleSsh(vault, owner, collecting = false) {
  const { env, ctx } = vault;
  need(ctx.id.toString() === vaultId(env, owner).toString());
  return env.CONNECTIONS.get(timerId(env, owner)).armSsh(owner, collecting);
}

export async function armSsh({ env, ctx }, owner, collecting) {
  need(ctx.id.toString() === timerId(env, owner).toString());
  const { storage } = ctx, { sql } = storage;
  sql.exec('CREATE TABLE IF NOT EXISTS ssh_wakeup (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL)');
  sql.exec('INSERT OR IGNORE INTO ssh_wakeup VALUES(1,?)', owner);
  need(sql.exec('SELECT owner FROM ssh_wakeup WHERE id=1').one().owner === owner);
  // Legacy vault ticks must never keep pushing a pending SSH alarm into the future.
  const scheduled = await storage.getAlarm();
  const due = Date.now() + (collecting ? 15000 : 1500);
  if (scheduled !== null && scheduled > Date.now() && scheduled <= due) return scheduled;
  await storage.setAlarm(due);
  return due;
}

export function fireSshTimer({ env, ctx }) {
  const { sql } = ctx.storage;
  if (!exists(sql, 'ssh_wakeup')) return null;
  const { owner } = sql.exec('SELECT owner FROM ssh_wakeup WHERE id=1').one();
  need(ctx.id.toString() === timerId(env, owner).toString());
  return env.CONNECTIONS.get(vaultId(env, owner)).executeQueuedSsh(owner);
}

export function forwardLegacySsh(vault) {
  const { sql } = vault.ctx.storage;
  if (!exists(sql, 'ssh_tasks') || !sql.exec("SELECT 1 FROM ssh_tasks WHERE status='queued' LIMIT 1").toArray().length) return;
  return scheduleSsh(vault, sql.exec('SELECT owner FROM connection_owner WHERE id=1').one().owner);
}

export function checkSshTarget({ env, ctx }, owner) {
  need(ctx.id.toString() === vaultId(env, owner).toString());
  need(ctx.storage.sql.exec('SELECT owner FROM connection_owner WHERE id=1').one().owner === owner);
}
