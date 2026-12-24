import { checkVps as need } from './vps-contract.mjs';
import { iapToken } from './ssh-iap-auth.mjs';

const protocol = 'relay.tunnel.cloudproxy.app';
const maxFrame = 16384, maxBytes = 4 * 1024 * 1024;

// Google IAP v4: one binary message per frame, network byte order. Never resume a
// session: an interrupted SSH exec must be reconciled, not replayed.
export function relaySocket(ws, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let input, connected = false, ended = false, sent = 0, acknowledged = 0, received = 0;
    const timer = setTimeout(fail, timeoutMs);
    function finish(error) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (error) { reject(error); input.error(error); }
      else input.close();
      if (ws.readyState < 2) ws.close();
    }
    function fail() { finish(new Error('IAP tunnel unavailable')); }
    const close = async () => finish();
    const readable = new ReadableStream({ start(controller) { input = controller; }, cancel:fail },
      { highWaterMark:256 * 1024, size:chunk => chunk.length + 64 });
    const writable = new WritableStream({ close, abort:fail, write(chunk) {
      need(!ended && chunk instanceof Uint8Array && sent + chunk.length <= maxBytes);
      for (let offset = 0; offset < chunk.length; offset += maxFrame) {
        const bytes = chunk.subarray(offset, offset + maxFrame);
        const frame = new DataView(new ArrayBuffer(6 + bytes.length));
        frame.setUint16(0, 4); frame.setUint32(2, bytes.length);
        new Uint8Array(frame.buffer, 6).set(bytes);
        sent += bytes.length;
        ws.send(frame.buffer);
      }
    }});
    function message(data) {
      need(data instanceof ArrayBuffer && data.byteLength >= 6 && data.byteLength <= maxFrame+6);
      const view = new DataView(data), tag = view.getUint16(0);
      if (tag === 7) {
        need(connected && data.byteLength === 10);
        const count = Number(view.getBigUint64(2));
        need(count >= acknowledged && count <= sent);
        acknowledged = count;
        return;
      }
      const size = view.getUint32(2);
      need(size > 0 && data.byteLength === size+6);
      if (!connected) {
        need(tag === 1);
        connected = true; clearTimeout(timer);
        resolve({ readable, writable, close });
        return;
      }
      need(tag === 4 && received + size <= maxBytes && input.desiredSize >= size + 64);
      received += size;
      input.enqueue(new Uint8Array(data, 6));
      const ack = new DataView(new ArrayBuffer(10));
      ack.setUint16(0, 7); ack.setBigUint64(2, BigInt(received));
      ws.send(ack.buffer);
    }
    try {
      ws.binaryType = 'arraybuffer';
      ws.addEventListener('message', event => {
        if (!ended) try { message(event.data); } catch { fail(); }
      });
      ws.addEventListener('error', fail);
      ws.addEventListener('close', fail);
      ws.accept();
    } catch { fail(); }
  });
}

export async function openIap({ project, zone, instance }, identity, transport = fetch) {
  const token = await iapToken(identity, transport);
  const query = new URLSearchParams({ project, zone, instance, interface:'nic0', port:'22', newWebsocket:'True' });
  // Bound the upgrade only, not the lifetime of the established SSH stream.
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
  let response;
  try {
    response = await transport(`https://tunnel.cloudproxy.app/v4/connect?${query}`, {
      redirect:'manual', signal:controller.signal,
      // Google Cloud SDK iap_tunnel_websocket_helper.TUNNEL_CLOUDPROXY_ORIGIN.
      // A 101 without this client origin is followed by close 4021 before SSH.
      headers:{ Upgrade:'websocket', Origin:'bot:iap-tunneler', 'Sec-WebSocket-Protocol':protocol, Authorization:`Bearer ${token}` },
    });
  } finally { clearTimeout(timer); }
  const ws = response.webSocket;
  need(response.status === 101 && ws);
  if (response.headers.get('Sec-WebSocket-Protocol') !== protocol) {
    ws.accept(); ws.close(); throw new Error('IAP negotiation failed');
  }
  return relaySocket(ws);
}
