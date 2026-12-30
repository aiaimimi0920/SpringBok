export const maxSnapshotBytes = 8 * 1024 * 1024;
function check(ok) { if (!ok) throw new Error('invalid recovery snapshot'); }
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 350 && !/[\x00-\x1f\x7f]/.test(value);
const matches = re => value => text(value) && re.test(value);
const id = matches(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
const digest = matches(/^[a-f0-9]{64}$/), task = matches(/^dc-[a-f0-9]{32}$/);
const instance = matches(/^(?:dc|im)-[a-f0-9]{32}$/), imported = matches(/^im-[a-f0-9]{32}$/);
const account = matches(/^(?:[a-f0-9]{32}|github:[a-z0-9][a-z0-9_.-]{0,99}\/[a-z0-9][a-z0-9_.-]{0,99})$/);
const positive = value => Number.isSafeInteger(value) && value > 0;
const bit = value => value === 0 || value === 1;
const list = value => Array.isArray(value) && value.length <= 8192;
function record(value, schema) {
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === Object.keys(schema).length);
  for (const [name, valid] of Object.entries(schema)) check(Object.hasOwn(value, name) && valid(value[name]));
}

export function snapshotAccounts(vault) {
  record(vault, { connections: list, resources: list, imports: list, deployments: list });
  const scopes = new Set();
  for (const row of vault.connections) {
    record(row, { id, provider: v => ['cloudflare', 'github'].includes(v), target: text, revision: positive, state: text });
    if (row.provider === 'cloudflare') { check(/^[a-f0-9]{32}$/.test(row.target)); scopes.add(row.target); }
  }
  for (const row of vault.resources) record(row, { id, connection: id, kind: text, remoteId: text });
  for (const row of vault.imports) record(row, { id: imported });
  for (const row of vault.deployments) {
    record(row, { task, instance, digest, createdAt: positive, account, accounts: v => list(v) && v.length && v.every(account) });
    scopes.add(row.account);
    for (const scope of row.accounts) scopes.add(scope);
  }
  check(scopes.size <= 64);
  return [...scopes].sort();
}

export function validateSnapshot(value, owner) {
  record(value, { schemaVersion: v => v === 1, owner: digest, startedAt: positive, completedAt: positive,
    vault: v => !!v, locks: list });
  check(value.owner === owner && value.startedAt <= value.completedAt);
  const scopes = snapshotAccounts(value.vault);
  check(scopes.length === value.locks.length);
  for (const [i, lock] of value.locks.entries()) {
    record(lock, { account, claims: list, imports: list, deletions: list, reservations: list, active: list });
    check(scopes[i] === lock.account);
    for (const row of lock.claims) record(row, { task, instance, digest, superseded: bit });
    for (const row of lock.imports) record(row, { id: imported });
    for (const row of lock.deletions) record(row, { operation: task, instance, digest, finished: bit });
    const owned = new Set([...lock.claims.map(r => r.task), ...lock.imports.map(r => r.id)]);
    for (const row of lock.reservations) record(row, { task: v => owned.has(v), key: text });
    for (const row of lock.active) record(row, { task: v => task(v) && (owned.has(v) || lock.deletions.some(d => d.operation === v)) });
  }
  check(new TextEncoder().encode(JSON.stringify(value)).length <= maxSnapshotBytes);
  return value;
}
