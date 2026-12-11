import { connectedStub, connectedTaskId } from './connected-store.mjs';
import { serviceEntries, serviceSummary } from './service-instance.mjs';
import { canonicalSba, exactSba, requireSba, sbaDigest } from './sba-control.mjs';
import { openToken } from './connections-crypto.mjs';
import { readJson } from './connections-provider.mjs';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const namespaceId = /^[a-f0-9]{32}$/;
const workerName = /^[a-z][a-z0-9-]{1,62}$/;
const observedKinds = new Set(['d1', 'kv']);

function inventory(instance) {
  const resources = Object.values(instance.resources);
  const workers = instance.targets.filter(row => row.kind === 'worker').map(row => row.value).sort();
  requireSba(namespaceId.test(instance.accountId) && instance.connections.cloudflare &&
    instance.targets.every(row => ['worker', 'domain'].includes(row.kind) && (row.accountId ?? instance.accountId) === instance.accountId) &&
    workers.length > 0 && workers.length <= 8 && workers.every(name => workerName.test(name)) && new Set(workers).size === workers.length);
  requireSba(resources.length > 0 && resources.length <= 24 && resources.every(row =>
    row.accountId === instance.accountId && observedKinds.has(row.kind) && (row.kind === 'd1' ? uuid : namespaceId).test(row.remoteId)));
  return { workers, resources: [...new Set(resources.map(row => `${row.kind}/${row.remoteId}`))].sort() };
}

export function observationEligible(instance, job, verification) {
  if (instance.previewOf || job?.request.action !== 'update' || job.status !== 'unknown' || job.result?.status !== 'unknown' ||
    !job.permitId || !Number.isSafeInteger(job.runId) || verification?.status !== 'succeeded') return false;
  try { inventory(instance); return true; } catch { return false; }
}

async function readWorker(account, token, name, earliest, latest) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${name}`;
  async function get(path) {
    const reply = await readJson(base + path, token, false);
    requireSba(reply.success === true && reply.result && typeof reply.result === 'object');
    return reply.result;
  }
  async function active() {
    const { deployments } = await get('/deployments');
    const first = Array.isArray(deployments) && deployments[0], version = first?.versions?.[0], time = Date.parse(first?.created_on);
    requireSba(uuid.test(first?.id) && Array.isArray(first.versions) && first.versions.length === 1 &&
      uuid.test(version?.version_id) && version.percentage === 100 && time >= earliest && time <= latest);
    return { name, deploymentId: first.id, versionId: version.version_id, deployedAt: time };
  }
  const release = await active(), { bindings } = await get('/settings');
  requireSba(Array.isArray(bindings) && bindings.length <= 128);
  const data = [];
  for (const binding of bindings) {
    requireSba(binding && typeof binding.type === 'string');
    if (binding.type === 'd1') { requireSba(uuid.test(binding.id)); data.push('d1/' + binding.id); }
    if (binding.type === 'kv_namespace') { requireSba(namespaceId.test(binding.namespace_id)); data.push('kv/' + binding.namespace_id); }
    requireSba(!['r2_bucket', 'durable_object_namespace', 'hyperdrive'].includes(binding.type));
  }
  requireSba(canonicalSba(release) === canonicalSba(await active()));
  return { ...release, bindings: [...new Set(data)].sort() };
}

export function serviceObservation(vault, taskId) {
  const sql = vault.ctx.storage.sql;
  if (!taskId || !sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='service_observations'").toArray().length) return null;
  const row = sql.exec('SELECT record FROM service_observations WHERE task=?', taskId).toArray()[0];
  return row ? JSON.parse(row.record) : null;
}

function current(vault, owner, input) {
  const entry = serviceEntries(vault.deploymentIndex(owner), input.instanceId)[0];
  requireSba(entry?.taskId === input.previousTaskId &&
    !vault.deletionRecord(owner, input.instanceId) && !vault.retirementRecord(owner, input.instanceId));
  return entry;
}

export async function observationPlan(vault, owner, input) {
  exactSba(input, ['instanceId', 'previousTaskId']); connectedTaskId(input.instanceId); connectedTaskId(input.previousTaskId);
  current(vault, owner, input);
  const bundle = await connectedStub(vault.env, input.previousTaskId).fullState(owner);
  requireSba(!bundle.uninitialized && bundle.verification);
  const { record: { plan }, job, verification } = bundle, instance = serviceSummary(input.previousTaskId, plan);
  const verified = await connectedStub(vault.env, verification.taskId).fullState(owner);
  const proof = verified.job, request = job?.request;
  requireSba(instance.id === input.instanceId && plan.application.declaration.target === 'cloudflare-workers' &&
    observationEligible(instance, job, proof) &&
    verified.record.plan.verificationOf === input.previousTaskId && proof.request.taskId === verification.taskId &&
    proof.request.action === 'verify' && proof.result?.status === 'succeeded' &&
    proof.request.sourceSha === request.sourceSha && proof.request.applicationVersion === request.applicationVersion &&
    canonicalSba(proof.request.configuration) === canonicalSba(request.configuration) &&
    Number.isSafeInteger(job.submittedAt) && Number.isSafeInteger(verification.createdAt) && verification.createdAt >= job.submittedAt);
  const expected = inventory(instance), { row, sealed } = vault.activeConnection(instance.connections.cloudflare.id);
  requireSba(row.provider === 'cloudflare' && row.target === instance.accountId);
  const token = await openToken(vault.env.CONNECTIONS_ENCRYPTION_KEY, owner, row, sealed);
  const components = await Promise.all(expected.workers.map(name => readWorker(row.target, token, name, job.submittedAt - 999, verification.createdAt)));
  requireSba(canonicalSba([...new Set(components.flatMap(worker => worker.bindings))].sort()) === canonicalSba(expected.resources));
  const connection = { id: row.id, revision: row.revision };
  vault.activeConnection(connection.id, connection.revision);
  current(vault, owner, input);
  const candidate = { ...input, accountId: row.target, connection, components, verificationTaskId: verification.taskId,
    requestedSourceSha: request.sourceSha, requestedVersion: request.applicationVersion,
    receiptDigest: await sbaDigest(job.result), verificationDigest: await sbaDigest(proof.result) };
  return { ...candidate, digest: await sbaDigest(candidate) };
}

export async function recordObservation(vault, owner, input) {
  exactSba(input, ['operationId', 'plan', 'expiresAt']); connectedTaskId(input.operationId);
  const { instanceId, previousTaskId } = input.plan;
  connectedTaskId(instanceId); connectedTaskId(previousTaskId);
  const found = () => {
    const prior = serviceObservation(vault, previousTaskId);
    if (prior) {
      const { operationId, observedAt, status, preservation, ...plan } = prior;
      requireSba(operationId === input.operationId && canonicalSba(plan) === canonicalSba(input.plan));
    }
    return prior;
  };
  current(vault, owner, input.plan);
  const prior = found(); if (prior) return prior;
  const fresh = await observationPlan(vault, owner, { instanceId, previousTaskId });
  requireSba(canonicalSba(fresh) === canonicalSba(input.plan));
  return vault.ctx.storage.transactionSync(() => {
    current(vault, owner, fresh);
    const existing = found(); if (existing) return existing;
    requireSba(input.expiresAt > Date.now());
    vault.activeConnection(fresh.connection.id, fresh.connection.revision);
    const record = { ...fresh, operationId: input.operationId, observedAt: Date.now(), status: 'runtime-observed', preservation: 'unknown' };
    const sql = vault.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS service_observations (task TEXT PRIMARY KEY, record TEXT NOT NULL)');
    sql.exec('INSERT INTO service_observations VALUES(?,?)', previousTaskId, JSON.stringify(record));
    return record;
  });
}
