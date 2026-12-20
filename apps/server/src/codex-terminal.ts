import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { codexRequest } from '@cc-desk-tunnel/protocol';
import type { z } from 'zod';
import { definedEnvironment, NativeTerminal } from './native-terminal.ts';
import { nativeCodex } from './codex-native.ts';
import { codexWords } from './codex-words.ts';

// Disambiguate escape codes (1) and report alternate keys (4), as Claude Code asks for them.
export const KITTY_FLAGS = 1 | 4;

type Options = Omit<Parameters<typeof nativeCodex>[0], 'terminal' | 'start'> & {
  start: Extract<z.infer<typeof codexRequest>, { action: 'terminal' }>;
};

export function hostedCodex(options: Options) {
  const { executable, root, send, session, socket, start } = options;
  const say = codexWords(start.language);
  const token = randomBytes(32).toString('hex');
  const bridge = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: ({ req }: { req: IncomingMessage }) =>
      !req.headers.origin && req.headers.authorization === 'Bearer ' + token,
  });
  let terminal: NativeTerminal | undefined;
  let ui: WebSocket | undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    socket.off('close', close);
    ui?.terminate();
    bridge.close();
    const closing = terminal?.close();
    if (closing) options.watch?.(closing);
    gateway.close();
  }
  const gateway = nativeCodex({
    ...options,
    terminal: {
      reply: (message) => {
        if (ui?.readyState === WebSocket.OPEN) ui.send(JSON.stringify(message));
      },
      stopped: close,
    },
  });
  const fail = (error: Error) => gateway.close(error.message);
  socket.once('close', close);
  bridge.on('error', fail);
  bridge.on('connection', (ws) => {
    if (closed || ui) return ws.terminate();
    ui = ws;
    ws.on('error', fail);
    ws.on('message', (raw, binary) => {
      if (closed || binary) return;
      try {
        gateway.fromTerminal(JSON.parse(raw.toString()));
      } catch (e) {
        fail(e as Error);
      }
    });
  });
  bridge.once('listening', () => {
    const address = bridge.address();
    if (closed || !address || typeof address === 'string') return;
    const args = [
      '--remote',
      'ws://127.0.0.1:' + address.port,
      '--remote-auth-token-env',
      'CODEXDT_TERMINAL_TOKEN',
    ];
    if (start.model) args.push('-m', start.model);
    if (session.thread) args.push('resume', session.thread);
    if (start.prompt) args.push('--', start.prompt);
    try {
      terminal = new NativeTerminal(
        executable,
        args,
        {
          cwd: join(root, 'codex', 'empty'),
          cols: start.cols,
          rows: start.rows,
          // The TUI asks for kitty flags 7. On Windows, with key releases (2) reported, the console hands the client
          // Backspace, Enter and Tab as win32-input-mode records, which the TUI cannot read. Claude Code asks for
          // 1, or 1 and 4, and those keys stay plain.
          keyboard: KITTY_FLAGS,
          env: {
            ...definedEnvironment(process.env),
            TERM: 'xterm-256color',
            // The TUI copies to the clipboard of the machine it runs on unless it is in an SSH session; then it
            // sends OSC 52, which reaches the client's terminal and so its clipboard.
            SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
            CODEXDT_TERMINAL_TOKEN: token,
          },
        },
        (text, bytes) => send('screen', { text, bytes }),
        (code) => {
          if (closed) return;
          send('exit', { code });
          close();
        },
      );
      send('ready', { id: session.id });
    } catch (e) {
      fail(e as Error);
    }
  });
  const fromTunnel = (raw: unknown) => {
    if (closed) return;
    try {
      const message = codexRequest.parse(raw);
      if (message.action === 'input' && terminal) terminal.write(message.text);
      else if (message.action === 'resize' && terminal) terminal.resize(message.cols, message.rows);
      else if (message.action === 'ack' && terminal) terminal.acknowledge(message.bytes);
      else if (message.action === 'result') gateway(raw);
      else throw Error(say('service:codex.badTerminalMessage'));
    } catch (e) {
      fail(e as Error);
    }
  };
  return Object.assign(fromTunnel, { close });
}
