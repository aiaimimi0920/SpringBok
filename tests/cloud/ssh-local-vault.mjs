// Only substitute the test host's DNS resolution. Use the real SSH client, verifier,
// credentials vault, remote command, alarms, container runtime and receipt collector.
import { ConnectionVault as Vault } from '../../cloud/connections-store.mjs';
import { sshAction, runSshJob } from '../../cloud/ssh-store.mjs';
import { executeSsh } from '../../cloud/ssh-client.mjs';
import { checkVaultTarget } from '../../cloud/control-recovery.mjs';
export * from '../../cloud/worker.mjs';
export { default } from '../../cloud/worker.mjs';

function local(host,key,request) {
  if (host.host !== 'vps.test.invalid' || host.iap) throw new Error('test target');
  return executeSsh({ ...host, host:'127.0.0.1' },key,request);
}
export class ConnectionVault extends Vault {
  ssh(owner,op,input) { return sshAction(this,owner,op,input,local); }
  executeQueuedSsh(owner) {
    checkVaultTarget(this,owner);
    return runSshJob(this,local);
  }
}
