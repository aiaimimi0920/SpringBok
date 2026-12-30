import gateway from './gateway-ssh.json' with { type: 'json' };
import { checkVps, repositoryName } from './vps-contract.mjs';
import { exact } from './protocol.mjs';
import { publicSource } from './ssh-manifest.mjs';

// Operators review profiles with the control plane, never take executable Compose from a request.
export function profiles(env) {
  const extra = JSON.parse(env.VPS_HTTP_APPS ?? '[]');
  checkVps(Array.isArray(extra) && extra.length <= 20);
  const list = [gateway];
  for (const row of extra) {
    const declared = Object.hasOwn(row,'source');
    exact(row, ['id', 'repository', declared ? 'source' : 'containerPort']);
    checkVps(typeof row.id === 'string' && /^[a-z][a-z0-9-]{1,39}$/.test(row.id) &&
      !list.some(p => p.id === row.id) && repositoryName(row.repository) && row.repository !== gateway.repository &&
      (declared ? publicSource(row.source) : Number.isInteger(row.containerPort) && row.containerPort > 0 && row.containerPort <= 65535));
    list.push({ ...row, service: 'web', dependencies: {} });
  }
  return list;
}

export async function checkedFiles(profile, read = fetch) {
  if (profile.service === 'web') {
    checkVps(Number.isInteger(profile.containerPort) && profile.containerPort > 0 && profile.containerPort <= 65535);
    const service = { image: profile.repository, restart: 'unless-stopped',
      ports: ['127.0.0.1:${SERVICE_PORT}:' + profile.containerPort] };
    return { 'docker-compose.yml': JSON.stringify({ services: { web: service } }) };
  }
  checkVps(profile.id === gateway.id);
  const files = {};
  for (let n = 0; n < gateway.files.length; n += 3) {
    await Promise.all(gateway.files.slice(n, n + 3).map(async path => {
      const url = `https://raw.githubusercontent.com/${gateway.source}/${gateway.commit}/deploy/${path}`;
      // workerd rejects redirect: 'error' without a compatibility flag. Never follow a 3xx.
      const response = await read(url, { signal: AbortSignal.timeout(15000), redirect: 'manual' });
      checkVps(response.status === 200 && response.body);
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      let size = 0, text = '';
      for await (const chunk of response.body) {
        size += chunk.length; checkVps(size <= 131072); text += decoder.decode(chunk, { stream: true });
      }
      files[path] = (text + decoder.decode()).replaceAll('\r\n', '\n');
    }));
  }
  const input = gateway.files.map(path => `${path}\0${files[path]}\0`).join('');
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  checkVps('sha256:' + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('') === gateway.bundleDigest);
  return files;
}
