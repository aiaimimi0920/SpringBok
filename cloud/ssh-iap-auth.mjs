import { checkVps as need } from './vps-contract.mjs';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const encoder = new TextEncoder();
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/, '');
const segment = value => base64url(encoder.encode(JSON.stringify(value)));

async function signingKey(pem) {
  need(typeof pem === 'string' && pem.length <= 4096);
  const match = /^-----BEGIN PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END PRIVATE KEY-----(?:\r?\n)?$/.exec(pem);
  need(match);
  const bytes = Uint8Array.from(atob(match[1]), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', bytes, { name:'RSASSA-PKCS1-v1_5', hash:'SHA-256' }, false, ['sign']);
  need(key.algorithm.modulusLength >= 2048 && key.algorithm.modulusLength <= 4096);
  return key;
}

// Accept Google's exported JSON, but persist neither extra fields nor configurable URLs.
export async function serviceIdentity(input) {
  const { type, token_uri, universe_domain, client_email, private_key_id, private_key } = input;
  need(type === 'service_account' && token_uri === tokenUrl && (universe_domain === undefined || universe_domain === 'googleapis.com'));
  need(typeof client_email === 'string' && /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/.test(client_email));
  need(typeof private_key_id === 'string' && /^[a-f0-9]{40}$/.test(private_key_id));
  await signingKey(private_key);
  return { client_email, private_key_id, private_key };
}

async function readToken(response) {
  need(response.status === 200 && response.body);
  let size = 0, text = '';
  const decoder = new TextDecoder('utf-8', { fatal:true });
  for await (const part of response.body) {
    size += part.byteLength;
    need(size <= 16384);
    text += decoder.decode(part, { stream:true });
  }
  const { token_type, expires_in, access_token } = JSON.parse(text + decoder.decode());
  need(token_type === 'Bearer' && Number.isSafeInteger(expires_in) && expires_in > 0 &&
    typeof access_token === 'string' && /^[A-Za-z0-9._~+/-]{1,8192}=*$/.test(access_token));
  return access_token;
}

export async function iapToken(identity, transport) {
  const key = await signingKey(identity.private_key), iat = Math.floor(Date.now()/1000);
  const header = segment({ alg:'RS256', typ:'JWT', kid:identity.private_key_id });
  const claims = segment({ iss:identity.client_email, aud:tokenUrl, scope:'https://www.googleapis.com/auth/cloud-platform', iat, exp:iat+300 });
  const unsigned = `${header}.${claims}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned));
  const assertion = `${unsigned}.${base64url(new Uint8Array(signature))}`;
  const response = await transport(tokenUrl, { method:'POST', redirect:'manual', signal:AbortSignal.timeout(8000),
    headers:{ 'content-type':'application/x-www-form-urlencoded' },
    body:new URLSearchParams({ grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString() });
  return readToken(response);
}
