export const iap = { project:'demo-123', zone:'us-central1-a', instance:'test-vm' };
export async function accountFixture() {
  const pair = await crypto.subtle.generateKey({ name:'RSASSA-PKCS1-v1_5', hash:'SHA-256',
    modulusLength:2048, publicExponent:new Uint8Array([1,0,1]) }, true, ['sign','verify']);
  const body = Buffer.from(await crypto.subtle.exportKey('pkcs8',pair.privateKey)).toString('base64');
  return { publicKey:pair.publicKey, account:{ type:'service_account', client_email:'iap-test@demo-123.iam.gserviceaccount.com',
    private_key_id:'a'.repeat(40), token_uri:'https://oauth2.googleapis.com/token',
    private_key:`-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n` } };
}
