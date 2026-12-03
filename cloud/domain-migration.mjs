import { deploymentValue, optionalDomain, setDeploymentValue } from './deployment-contract.mjs';
import { canonicalSba, exactSba, requirePlan, requireSba } from './sba-control.mjs';

const same = (left, right) => canonicalSba(left) === canonicalSba(right);
const compatible = value => requirePlan(value, 'declaration-incompatible');
const singleWorker = d => d.schemaVersion === 2 && d.accountMode === 'single' && d.target === 'cloudflare-workers';
const pathName = t => t.path.join('.');
const origin = value => {
  if (typeof value !== 'string' || value.length > 253 + 8 || !value.startsWith('https://')) return false;
  const labels = value.slice(8).split('.');
  return labels.length > 1 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
};

// Both plans come from the owner's authenticated source/parent. Only paths resolved from
// fresh registered Zone selections may change. Reconstruct the entire expected declaration
// and configuration; do not strip arbitrary target-looking keys from a comparison.
export function migrationEdges(old, next, selected) {
  const prior = old.application.declaration, d = next.application.declaration;
  compatible(singleWorker(prior) && singleWorker(d) && !old.previewOf && !old.verificationOf &&
    old.application.manifest.schemaVersion === 3 && next.application.manifest.schemaVersion === 3 &&
    same(old.connections, next.connections) && same(old.accounts, next.accounts) &&
    same(old.applicationSecrets, next.applicationSecrets) && same(old.application.manifest.secrets, next.application.manifest.secrets));
  const expected = structuredClone(prior), config = structuredClone(old.configuration), edges = [];
  const active = new Set(prior.targets.filter(t=>t.kind==='domain').map(t=>deploymentValue(config,t.path)));
  for (const field of d.fields.slice(prior.fields.length)) {
    const target = d.targets.find(t => pathName(t) === pathName(field));
    compatible(target && selected.includes(pathName(field)) && optionalDomain(d, target) &&
      deploymentValue(prior.defaults, field.path) === undefined && deploymentValue(config, field.path) === undefined &&
      !prior.fields.some(f => pathName(f) === pathName(field)));
    expected.fields.push(field); setDeploymentValue(expected.defaults, field.path, '');
  }
  for (const target of d.targets.slice(prior.targets.length)) {
    compatible(selected.includes(pathName(target)) && optionalDomain(d, target) &&
      expected.fields.slice(prior.fields.length).some(f => pathName(f) === pathName(target)));
    expected.targets.push(target);
  }
  compatible(same(expected, d));
  for (const path of [...selected].sort()) {
    const target = d.targets.find(t => t.kind === 'domain' && t.account === 'runtime' && pathName(t) === path);
    compatible(target);
    const previous = deploymentValue(old.configuration, target.path), from = previous === '' || previous === undefined ? null : previous;
    const to = deploymentValue(next.configuration, target.path);
    compatible((from === null ? optionalDomain(d, target) : origin(from)) && origin(to) && !to.endsWith('.workers.dev') && !active.has(to));
    edges.push({path, from, to}); setDeploymentValue(config, target.path, to);
  }
  compatible(edges.length > 0 && same(config, next.configuration));
  return edges;
}

// Second guard inside the account's SQLite transaction: the declared edge must exactly
// explain the difference from the latest claim. Never release the previous origin here.
export function migratedClaimKeys(prior, keys, edges) {
  requireSba(Array.isArray(edges) && edges.length > 0 && edges.length <= 8);
  const expected = new Set(prior), added = new Set(), paths = new Set();
  for (const edge of edges) {
    exactSba(edge, ['path', 'from', 'to']);
    requireSba(typeof edge.path === 'string' && !paths.has(edge.path) &&
      /^(?:[A-Za-z][A-Za-z0-9_]{0,63}\.){0,5}[A-Za-z][A-Za-z0-9_]{0,63}$/.test(edge.path) &&
      origin(edge.to) && !edge.to.endsWith('.workers.dev') && (edge.from === null || origin(edge.from)));
    const key = 'identity:' + edge.to; paths.add(edge.path);
    requireSba(!prior.includes(key) && !added.has(key) && (edge.from === null || expected.delete('identity:' + edge.from)));
    added.add(key);
  }
  requireSba(same([...expected, ...added].sort(), keys));
  return added;
}
