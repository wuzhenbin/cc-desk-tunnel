// Enable Web on the local native instance using the desktop protocol.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
const read = (name) => readFileSync(join(homedir(), '.cc-desk-tunnel', 'mac-native', name), 'utf8');
const token = read('token').trim();
const ca = read('cert.pem');
const origin = 'https://127.0.0.1:8787';
const socket = new WebSocket('wss://127.0.0.1:8787/ws', { ca });
const send = (value) => socket.send(JSON.stringify(value));
const requestId = randomUUID();
const timer = setTimeout(() => {
  throw new Error('Timeout waiting for Web settings');
}, 10000);
socket.on('open', () => {
  send({ type: 'auth', protocolVersion: PROTOCOL_VERSION, token, deviceName: 'Mac local setup' });
  send({ type: 'device', id: '69f2cd9b-7a92-4196-8438-8b76be077c44', platform: 'darwin' });
});
socket.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type === 'ready')
    send({ type: 'web.settings.update', requestId, values: { enabled: true } });
  if (msg.type === 'response' && msg.requestId === requestId) {
    if (!msg.ok) throw new Error(msg.code);
    clearTimeout(timer);
    socket.close();
    console.log(origin);
  }
});
