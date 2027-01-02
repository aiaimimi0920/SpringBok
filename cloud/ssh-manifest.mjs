import { exact } from './protocol.mjs';
import { template } from './ssh-nginx.mjs';
import { checkVps as need, digest, same } from './vps-contract.mjs';

export const publicSource = s => typeof s === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(s);
const commitId = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const validPort = n => Number.isInteger(n) && n >= 1 && n <= 65535;

// This schema is deliberately ASCII-only. Canonical scalar spelling
// also excludes escaped or duplicate keys hidden by JSON.parse's last-key wins.
export function parseManifest(text, profile) {
  const value = JSON.parse(text);
  const managed = value.schemaVersion === 2;
  exact(value, ['schemaVersion','id','repository','containerPort','image',...(managed ? ['imageCommit','nginx'] : [])]);
  if (managed) { need(commitId(value.imageCommit)); template(value.nginx); }
  need((managed || value.schemaVersion === 1) && value.id === profile.id && value.repository === profile.repository &&
    validPort(value.containerPort) && digest(value.image) && JSON.stringify(value) === text.replace(/[ \t\r\n]/g,''));
  return value;
}

export async function readManifest(profile, commit, read = fetch) {
  need(profile?.service === 'web' && publicSource(profile.source) && commitId(commit));
  const url = `https://raw.githubusercontent.com/${profile.source}/${commit}/.sba/vps.json`;
  const response = await read(url, { redirect:'manual',signal:AbortSignal.timeout(8000) });
  need(response.status === 200 && response.body);
  const bytes = new Uint8Array(4096);
  let n = 0;
  for await (const chunk of response.body) {
    need(n + chunk.length <= bytes.length);
    bytes.set(chunk,n); n += chunk.length;
  }
  const raw = bytes.subarray(0,n);
  const { containerPort, image, imageCommit, nginx } = parseManifest(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw),profile);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',raw));
  const checksum = 'sha256:' + Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('');
  return { commit,checksum,containerPort,image,...(nginx ? { imageCommit, nginx:template(nginx) } : {}) };
}

export function boundProfile(config, action, manifest, image, prior) {
  const declared = config.service === 'web' && !!config.source;
  const fromRepo = declared && ['install','update'].includes(action);
  need(fromRepo === (manifest !== undefined));
  if (!declared) return config;
  if (fromRepo) {
    exact(manifest,['commit','checksum','containerPort','image',...(manifest.nginx ? ['imageCommit','nginx'] : [])]);
    if (manifest.nginx) { need(commitId(manifest.imageCommit)); template(manifest.nginx); }
    need(commitId(manifest.commit) && digest(manifest.checksum) && manifest.image === image);
  }
  const containerPort = fromRepo ? manifest.containerPort : prior?.profile.containerPort;
  need(validPort(containerPort));
  return { ...config, containerPort };
}

export async function verifyManifest(config, plan) {
  need(same(boundProfile(config,plan.action,plan.manifest,plan.image,plan),plan.profile));
  if (plan.manifest) need(same(await readManifest(config,plan.manifest.commit),plan.manifest));
}
