import { exact } from './protocol.mjs';
import { checkVps as need, digest, same } from './vps-contract.mjs';
import { isUuid } from './catalog-contract.mjs';

// v1 preserves the original allowlist. v2 adds exactly one forwarded field.
export function template(value) {
  exact(value,['version','contentEncoding']);
  need([1,2].includes(value.version) && value.contentEncoding === (value.version === 2));
  return { version:value.version, contentEncoding:value.contentEncoding };
}
export function declaration(value) {
  exact(value,['version','contentEncoding','commit','expectedHash']);
  const { commit, expectedHash, ...params } = value;
  need(typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit) && digest(expectedHash));
  return { ...template(params),commit,expectedHash };
}
const siteId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,30}$/.test(value);
const bindingKeys = ['site','revision','baseline','versions'];
function checkBinding(b) {
  exact(b,bindingKeys);
  need(siteId(b.site) && isUuid(b.revision) && digest(b.baseline) && Array.isArray(b.versions) &&
    [[1],[2],[1,2]].some(v => same(v,b.versions)));
  return b;
}
export function registration(sql,instance) {
  const row = sql.exec('SELECT binding FROM ssh_nginx WHERE instance=?',instance).toArray()[0];
  return row ? checkBinding(JSON.parse(row.binding)) : null;
}
export function register(sql,plan,input) {
  const { instanceId,previousTaskId,revision,site,baseline,versions } = input;
  exact(input,['instanceId','previousTaskId','revision','site','baseline','versions']);
  need(isUuid(instanceId) && instanceId === plan.instance && previousTaskId === plan.head &&
    revision === (registration(sql,instanceId)?.revision ?? null));
  if (site === null) {
    need(revision && baseline === null && versions === null);
    sql.exec('DELETE FROM ssh_nginx WHERE instance=?',instanceId);
    return { binding:null };
  }
  const binding = checkBinding({site,revision:crypto.randomUUID(),baseline,versions});
  sql.exec('INSERT INTO ssh_nginx VALUES(?,?,?) ON CONFLICT(instance) DO UPDATE SET slot=excluded.slot,binding=excluded.binding',
    instanceId,plan.connection+'/'+site,JSON.stringify(binding));
  return { binding };
}
export function selectNginx(sql,plan,desired,previewed) {
  need(plan.head && ['nginx','update','verify'].includes(plan.action));
  const binding = registration(sql,plan.instance);
  need(binding && binding.versions.includes(desired.version));
  const commit = plan.release?.commit ?? plan.artifact?.commit ?? plan.manifest?.imageCommit;
  if (plan.action === 'update') need(commit === desired.commit);
  if (plan.manifest?.nginx) need(same(plan.manifest.nginx,templateOf(desired)));
  const nginx = { binding,desired };
  if (previewed) Object.assign(nginx,checkedDiff(nginx,previewed,plan.action));
  return nginx;
}
const templateOf = ({version,contentEncoding}) => template({version,contentEncoding});
export function checkedCurrent(current) {
  exact(current,['version','contentEncoding','hash']);
  need(digest(current.hash));
  return { ...templateOf(current), hash:current.hash };
}
export function checkedDiff(nginx,diff,action) {
  exact(diff,['before','after']);
  const before = checkedCurrent(diff.before), after = checkedCurrent(diff.after);
  need(before.hash === nginx.desired.expectedHash && same(templateOf(after),templateOf(nginx.desired)) &&
    (before.version === after.version) === (before.hash === after.hash));
  need(action === 'update' || (action === 'verify') === (before.version === after.version));
  return { before,after };
}
export function checkNginxInspection(plan,result) {
  exact(result,['status','nginx']);
  const diff = checkedDiff(plan.nginx,result.nginx,plan.action);
  need(same(diff.before,plan.nginx.before) && same(diff.after,plan.nginx.after));
}
