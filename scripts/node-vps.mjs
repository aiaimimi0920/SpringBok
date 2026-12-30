import { vpsStep } from '../src/vps/bridge.mjs';

try {
  const args = process.argv.slice(2);
  const flags = ['--credential', '--expected-origin', '--state', '--policy'];
  if (args.length !== 8 || flags.some((flag, i) => args[i * 2] !== flag)) throw new Error('invalid arguments');
  const status = await vpsStep({ file: args[1], expectedOrigin: args[3], directory: args[5], policy: args[7] });
  console.log(JSON.stringify({ operation: 'vps-compose', status }));
  if (['rejected', 'unknown', 'aborted'].includes(status)) process.exitCode = 2;
} catch {
  console.error('VPS step unconfirmed. Preserve state and inspect the original job. Usage: node scripts/node-vps.mjs --credential <execute-file> --expected-origin <https-origin> --state <private-directory> --policy <private-file>');
  process.exitCode = 1;
}
