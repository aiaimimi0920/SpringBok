import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { exact } from '../../cloud/protocol.mjs';
import { checkVps, digest, offer, same, selection, composeName } from '../../cloud/vps-contract.mjs';
import { parseJson, readRegular, sha256 } from '../node-install/package.mjs';

export function localTarget(policy, profile, composeBytes) {
  exact(policy, ['project', 'directory', 'composeFile', 'digests']);
  exact(profile, ['version', 'service', 'repository', 'dependencies', 'environment', 'privateVariables']);
  const { directory, project, composeFile, digests } = policy;
  checkVps(['docker-compose.yml', 'docker-compose.local.yml'].includes(composeFile));
  const { version, service, repository, dependencies, environment, privateVariables } = profile;
  checkVps(version === 1 && typeof directory === 'string' && isAbsolute(directory));
  checkVps(Array.isArray(dependencies) && dependencies.length <= 8 && dependencies.every(composeName) &&
    !dependencies.includes(service) && new Set(dependencies).size === dependencies.length);
  checkVps(environment && Object.getPrototypeOf(environment) === Object.prototype && Array.isArray(privateVariables));
  const keys = [...Object.keys(environment), ...privateVariables];
  checkVps(keys.length <= 16 && new Set(keys).size === keys.length && keys.every(k => typeof k === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(k)));
  checkVps(Object.values(environment).every(v => typeof v === 'string' && ['true', 'false'].includes(v)));
  const specDigest = `sha256:${sha256(JSON.stringify([profile, composeFile, sha256(composeBytes)]))}`;
  return { directory, profile, composeFile, target: offer({ project, service, repository, digests, specDigest }) };
}

export function loadTarget(file) {
  const policy = parseJson(readRegular(file, 4096, true));
  const { directory, composeFile } = policy;
  checkVps(['docker-compose.yml', 'docker-compose.local.yml'].includes(composeFile));
  checkVps(typeof directory === 'string' && isAbsolute(directory) && realpathSync(directory) === directory);
  const profile = parseJson(readRegular(join(directory, 'springbok.vps.json'), 4096));
  return localTarget(policy, profile, readRegular(join(directory, composeFile)));
}

// Only the trusted local project supplies Compose files. Never forward CLI output (config contains secrets).
class DockerExit extends Error {}
function docker(args, cwd, input, timeout = 15_000) {
  const result = spawnSync('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', ...args], { cwd, input, timeout, killSignal: 'SIGKILL',
    env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME }, encoding: 'utf8', maxBuffer: 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'], shell: false });
  checkVps(!result.error && !result.signal && Number.isInteger(result.status) && result.status >= 0);
  if (result.status !== 0) throw new DockerExit();
  return result.stdout.trim();
}

export function validateConfig(config, local, image) {
  const { target, profile } = local, service = config.services?.[target.service];
  checkVps(config.name === target.project && service?.image === image && !service.build && !service.privileged &&
    !service.network_mode && !service.healthcheck?.disable && Array.isArray(service.healthcheck?.test) &&
    ['CMD', 'CMD-SHELL'].includes(service.healthcheck.test[0]));
  checkVps((service.ports ?? []).every(port => ['127.0.0.1', '::1'].includes(port.host_ip) && /^[1-9][0-9]{0,4}$/.test(port.published)));
  checkVps((service.volumes ?? []).every(v => v.type === 'volume' ? !!config.volumes?.[v.source]?.name :
    v.type === 'bind' && isAbsolute(v.source)));
  checkVps(same(Object.keys(service.depends_on ?? {}).sort(), [...profile.dependencies].sort()));
  for (const [name, value] of Object.entries(profile.environment)) checkVps(service.environment?.[name] === value);
  for (const name of profile.privateVariables) {
    const value = service.environment?.[name];
    checkVps(typeof value === 'string' && value.trim().length >= 24);
  }
}

// A matching image alone cannot distinguish the bind-mount stack from the named-volume stack.
function checkBindings(run, id, config, service) {
  const inspect = field => JSON.parse(run(['container', 'inspect', '--format', `{{json .${field}}}`, id]));
  const mounts = inspect('Mounts'), ports = inspect('HostConfig.PortBindings') ?? {};
  const expected = config.services[service];
  checkVps(mounts.length === (expected.volumes ?? []).length && mounts.every(m =>
    expected.volumes.some(v => v.target === m.Destination && v.type === m.Type && m.RW === !v.read_only &&
      (m.Type === 'volume' ? m.Name === config.volumes[v.source].name : m.Source === v.source))));
  const published = Object.entries(ports).flatMap(([key, rows]) => rows.map(row => [key, row.HostIp, row.HostPort]));
  const wanted = (expected.ports ?? []).map(p => [`${p.target}/${p.protocol ?? 'tcp'}`, p.host_ip, String(p.published)]);
  checkVps(same(published.sort(), wanted.sort()));
}

function runtime(run, project, service) {
  const id = run(['ps', '-aq', '--no-trunc', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', `label=com.docker.compose.service=${service}`]);
  if (!id) return null;
  checkVps(/^[a-f0-9]{64}$/.test(id)); // Reject replicas or partial replacements.
  const format = '{{.Image}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}';
  const fields = run(['container', 'inspect', '--format', format, id]).split(' ');
  checkVps(fields.length === 3 && digest(fields[0]));
  return { id, imageId: fields[0], healthy: fields[1] === 'running' && fields[2] === 'healthy' };
}

function matches(run, current, image) {
  const digests = JSON.parse(run(['image', 'inspect', '--format', '{{json .RepoDigests}}', current.imageId]));
  return Array.isArray(digests) && digests.includes(image);
}

export function executeCompose(local, value, invoke = docker, reload = () => local, expiresAt = Infinity) {
  return composeResult(local, value, invoke, reload, expiresAt).outcome;
}

// Called only under the original journal lock. Never pull, start or repair a container here.
export function baselineRestored(local, request, invoke = docker) {
  const { target, directory, profile } = local;
  checkVps(same(target, request.target) && ['deploy', 'update'].includes(request.action));
  const { project, service, repository } = target;
  const image = `${repository}@${request.previous ?? request.image}`;
  const override = JSON.stringify({ services: { [service]: { image } } });
  const config = JSON.parse(invoke(['compose', '-p', project, '-f', local.composeFile, '-f', '-', 'config', '--format', 'json'], directory, override));
  validateConfig(config, local, image);
  const run = args => invoke(args, directory);
  for (const dependency of profile.dependencies) checkVps(runtime(run, project, dependency)?.healthy);
  const current = runtime(run, project, service);
  if (request.action === 'deploy') return current === null;
  if (!current?.healthy || !matches(run, current, image)) return false;
  checkBindings(run, current.id, config, service);
  return true;
}

export function composeResult(local, value, invoke = docker, reload = () => local, expiresAt = Infinity) {
  let started = false, code = 'PREFLIGHT_FAILED';
  try {
    const request = selection(value), { directory, target } = local;
    checkVps(same(target, request.target));
    const { project, service, repository } = target, image = `${repository}@${request.image}`;
    const run = args => invoke(args, directory);
    const override = JSON.stringify({ services: { [service]: { image } } });
    const compose = (args, timeout) => invoke(['compose', '-p', project, '-f', local.composeFile, '-f', '-', ...args], directory, override, timeout);
    let baseline;
    function inspect() {
      if (!started) code = 'BASELINE_CHANGED';
      const live = reload(); checkVps(live.directory === directory && same(live.target, target));
      if (!started) code = 'CONFIG_INVALID';
      const config = JSON.parse(compose(['config', '--format', 'json']));
      validateConfig(config, local, image);
      baseline ??= config; checkVps(same(baseline, config));
      if (!started) code = 'DEPENDENCY_UNHEALTHY';
      for (const dependency of local.profile.dependencies) checkVps(runtime(run, project, dependency)?.healthy);
      if (!started) code = 'BASELINE_CHANGED';
      const current = runtime(run, project, service);
      if (current) checkBindings(run, current.id, config, service);
      return current;
    }
    const before = inspect();
    if (request.action !== 'verify') {
      if (request.action === 'deploy') checkVps(before === null);
      else checkVps(before && matches(run, before, `${repository}@${request.previous}`));
      checkVps(Date.now() < expiresAt);
      code = 'IMAGE_PULL_FAILED';
      invoke(['pull', '--quiet', image], directory, undefined, 240_000);
      checkVps(same(inspect(), before) && Date.now() + 210_000 < expiresAt);
      started = true; code = 'COMPOSE_UNCONFIRMED';
      compose(['up', '-d', '--no-deps', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '180', service], 210_000);
    }
    code = started ? 'POSTCHECK_FAILED' : 'VERIFY_FAILED';
    const current = request.action === 'verify' ? before : inspect();
    checkVps(current?.healthy && matches(run, current, image));
    return { outcome: 'healthy' };
  } catch (error) {
    if (code === 'COMPOSE_UNCONFIRMED' && error instanceof DockerExit) code = 'COMPOSE_EXIT';
    return { outcome: started ? 'unknown' : 'rejected', code };
  }
}
