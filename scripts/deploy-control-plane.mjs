import { isDeepStrictEqual as equal } from 'node:util';
import { pathToFileURL } from 'node:url';

const versionId = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const check = (ok, reason) => { if (!ok) throw new Error(reason); };
const byName = (a, b) => a.name.localeCompare(b.name);

// Compare the provider's version resources, not the development Wrangler template.
// Secret bindings expose names, not secret contents. This is not a rotation mechanism.
function configuration(version, expected, origin) {
  check(version.id === expected, 'unexpected version');
  const { bindings, script_runtime: runtime, script } = version.resources;
  const map = new Map(bindings.map(binding => [binding.name, binding]));
  check(map.size === bindings.length && runtime?.compatibility_date && Array.isArray(script?.named_handlers), 'incomplete version');
  for (const flag of ['ENABLE_ADMIN', 'ENABLE_CONNECTIONS', 'ENABLE_CONNECTED_DEPLOYMENTS', 'ENABLE_SBA']) {
    check(map.get(flag)?.text === 'yes', 'required feature disabled');
  }
  check(map.get('ADMIN_ORIGIN')?.text === origin, 'wrong admin origin');
  for (const name of ['CONNECTIONS', 'CONNECTED_TASKS', 'DEPLOYMENT_LOCKS', 'SBA_TASKS', 'NODES', 'TARGET', 'REGISTRY', 'TELEMETRY']) {
    const binding = map.get(name);
    check(binding?.type === 'durable_object_namespace' && !!binding.namespace_id, 'missing durable namespace');
  }
  for (const [name, type] of Object.entries({ SBA_ENGINE: 'service', SBA_BUILDS: 'r2_bucket', ASSETS: 'assets',
    CONNECTIONS_ENCRYPTION_KEY: 'secret_text', SBA_GITHUB_TOKEN: 'secret_text' })) {
    check(map.get(name)?.type === type, 'missing production binding');
  }
  return { bindings: bindings.toSorted(byName), runtime, handlers: script.named_handlers, entrypoints: script.handlers };
}

// Promotion only. No script upload, migrations, settings edits, trigger edits or retries.
export async function deployControlPlane(env, args, fetchImpl = fetch) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, ADMIN_ORIGIN: origin,
    SPRINGBOK_BASE_VERSION: base, SPRINGBOK_CANDIDATE_VERSION: candidate, SPRINGBOK_MAIN_SHA: sha } = env;
  check(!args.length || (args.length === 1 && args[0] === '--promote'), 'invalid arguments');
  check(/^[a-f0-9]{32}$/.test(account) && token && versionId(base) && versionId(candidate) && base !== candidate &&
    /^[a-f0-9]{40}$/.test(sha) && origin?.startsWith('https://') && new URL(origin).origin === origin, 'invalid target');
  const worker = 'springbok', script = `scripts/${worker}/`, message = `SpringBok main ${sha}`;
  const expectedHosts = env.SPRINGBOK_DOMAINS?.split(',').sort();
  check(expectedHosts?.length === 3 && new Set(expectedHosts).size === 3 && expectedHosts.includes(new URL(origin).hostname), 'invalid domains');
  async function api(path, body) {
    const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/${path}`, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    check(response.ok, 'provider request failed');
    const { success, result, result_info: info } = await response.json();
    check(success === true && result, 'provider rejected request');
    if (path === 'domains') check(!(info?.total_pages > 1 || info?.total_count > result.length), 'incomplete domain list');
    return result;
  }
  async function active(expected) {
    const [domains, schedule, dev, traffic] = await Promise.all([
      api('domains'), api(script + 'schedules'), api(script + 'subdomain'), api(script + 'deployments'),
    ]);
    const hosts = domains.filter(row => row.service === worker).map(row => row.hostname).sort();
    check(equal(expectedHosts, hosts) && dev.enabled === false && dev.previews_enabled === false &&
      Array.isArray(schedule.schedules) && !schedule.schedules.length, 'unsafe triggers');
    const versions = traffic.deployments[0].versions;
    check(versions.length === 1 && versions[0].percentage === 100 && versions[0].version_id === expected, 'traffic changed');
    return hosts;
  }
  const hosts = await active(base);
  const [current, next] = await Promise.all([base, candidate].map(id => api(script + 'versions/' + id)));
  const baseline = configuration(current, base, origin);
  check(next.annotations?.['workers/message'] === message, 'candidate annotation mismatch');
  check(equal(baseline, configuration(next, candidate, origin)), 'configuration drift');
  check(equal(hosts, await active(base)), 'domain drift');
  if (args.length) {
    try {
      await api(script + 'deployments', { strategy: 'percentage', versions: [{ version_id: candidate, percentage: 100 }],
        annotations: { 'workers/message': message } });
      check(equal(hosts, await active(candidate)), 'domain drift');
      check(equal(baseline, configuration(await api(script + 'versions/' + candidate), candidate, origin)), 'configuration drift');
    } catch { throw new Error('promotion unconfirmed; inspect live deployment before proceeding'); }
  }
  return { status: args.length ? 'promoted' : 'checked', base, candidate, bindings: baseline.bindings.length, domains: hosts.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(await deployControlPlane(process.env, process.argv.slice(2))); }
  catch (error) {
    console.error(error.message === 'promotion unconfirmed; inspect live deployment before proceeding' ? error.message : 'Control plane preflight failed; promotion blocked.');
    process.exitCode = 1;
  }
}
