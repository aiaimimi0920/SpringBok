import { connect, SshClient } from '@workeryard/undershell/workers';
import { openIap } from './ssh-iap.mjs';
import { checkVps } from './vps-contract.mjs';
import { remoteCommand } from './ssh-remote.mjs';

const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
export async function generateKey() {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const pem = encode(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const prefix = new TextEncoder().encode('\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20');
  return { privateKey: `-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----\n`,
    publicKey: `ssh-ed25519 ${encode([...prefix, ...raw])} springbok` };
}

export async function executeSsh(connection, credential, payload, transport) {
  const { host, port, username, fingerprint } = connection;
  let client, socket;
  try {
    const options = { username, hostKeyFingerprint: fingerprint,
      auth: { kind: 'privateKey', privateKey: credential.privateKey, passphrase: credential.passphrase || undefined },
      timeoutMs: 12000, keepalive: { intervalMs: 15000, maxMissed: 3 } };
    if (connection.iap) {
      socket = await openIap(connection.iap, credential.serviceAccount, transport);
      client = await SshClient.connect({ socket, ...options });
    } else client = await connect({ host, port, ...options });
  } catch {
    await socket?.close();
    return { status: 'unstarted', code: 'SSH_CONNECT_FAILED' };
  }
  try {
    const result = await client.exec(remoteCommand, { stdin: JSON.stringify(payload), maxOutputBytes: 1024,
      signal: AbortSignal.timeout(['collect','reconcile','nginx'].includes(payload.mode) || payload.plan?.nginx ? 90000 : 25000) });
    checkVps(!result.truncated && !result.exitSignal && result.exitStatus === 0);
    return JSON.parse(result.stdout);
  } finally { await client.close(); }
}
