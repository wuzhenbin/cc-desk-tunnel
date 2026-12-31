import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import type { EventPayload, PermissionMode } from '@cc-desk-tunnel/protocol';
import { RpcError, startAppServer } from './codex-rpc.ts';
import type { AppServer, RpcMessage } from './codex-rpc.ts';
import {
  CODEX_CONFIG,
  CODEX_POLICY,
  codexCommand,
  codexEnvironment,
  codexMode,
} from './codex-run.ts';
import type { CodexOptions } from './codex-run.ts';
import { toolCallApproval } from './codex-elicitation.ts';
import { CodexStream, innerCommand } from './codex-stream.ts';
import type { CodexRequest } from './codex-stream.ts';
import { KITTY_FLAGS } from './codex-terminal.ts';
import { definedEnvironment, NativeTerminal } from './native-terminal.ts';
import { deviceRemoval } from './removal-check.ts';

// A Codex session's terminal: the official Codex TUI on the service, shown in ccdt as Claude Code's terminal is. The
// TUI talks to a `codex app-server` the service starts, through a bridge of the service's (`--remote`), so that what
// it does is the session's as a chat run's is: the thread the session keeps, the session prompt and MCP servers, the
// session's `ssh` to the user's computers, approvals as the mode says, and every item recorded as the session's events.
// Codex's own TUI answers what the service leaves to the user, there in the terminal.
export type CodexTerminalOptions = {
  codex: CodexOptions;
  // The native directory Codex runs in, and the session's thread to take up, if it has one.
  cwd: string;
  thread?: string;
  permissionMode: PermissionMode;
  // The session's instructions and its MCP servers, as a chat run gives them (`codexInstructions`, `codexMcpConfig`).
  instructions: string;
  mcp?: Record<string, unknown>;
  model?: string;
  execution: boolean;
  projectPath: string;
  ssh?: Parameters<typeof codexEnvironment>[1];
  cols: number;
  rows: number;
  // Each event of the terminal's turns; the session's thread, once Codex told it; each model request's tokens.
  emit: (payload: EventPayload) => void;
  bindThread: (thread: string) => void;
  usage?: (request: CodexRequest) => void;
  // What the TUI draws, and the terminal's end.
  data: (text: string, bytes: number) => void;
  exited: (code: number | null) => void;
  // Whether a turn is under way, as it changes.
  activity?: (working: boolean) => void;
  // Kept for the attach of another client (see NativeTerminal).
  screen?: { detached: () => void };
};

export class CodexSessionTerminal {
  process!: NativeTerminal;
  thread?: string;
  // The turn under way, which a message from elsewhere steers.
  turn?: string;
  private app!: AppServer;
  private bridge!: WebSocketServer;
  private ui?: WebSocket;
  private closed = false;
  private mapper: CodexStream;
  // Requests of Codex's the TUI is answering, by the ID the bridge gave them.
  private asked = new Map<number, (message: RpcMessage) => void>();
  private nextAsk = 1;
  private initialized: unknown;
  private readonly options: CodexTerminalOptions;
  private constructor(options: CodexTerminalOptions) {
    this.options = options;
    this.thread = options.thread;
    this.mapper = new CodexStream(options.emit, options.usage);
  }

  static async open(options: CodexTerminalOptions) {
    const terminal = new CodexSessionTerminal(options);
    await terminal.start();
    return terminal;
  }

  private async start() {
    const { options } = this;
    mkdirSync(options.cwd, { recursive: true, mode: 0o700 });
    const started = await startAppServer(
      codexCommand(options.codex),
      { cwd: options.cwd, env: codexEnvironment(options.codex, options.ssh) },
      {
        notification: (method, params) => this.fromCodex(method, params),
        request: (method, params) => this.askedByCodex(method, params),
        closed: () => void this.close(),
      },
    );
    this.app = started.app;
    this.initialized = started.initialized;
    const token = randomBytes(32).toString('hex');
    this.bridge = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      verifyClient: ({ req }: { req: IncomingMessage }) =>
        !req.headers.origin && req.headers.authorization === 'Bearer ' + token,
    });
    this.bridge.on('connection', (ws) => {
      if (this.closed || this.ui) return ws.terminate();
      this.ui = ws;
      ws.on('message', (raw, binary) => {
        if (binary) return;
        let message: RpcMessage;
        try {
          message = JSON.parse(raw.toString());
        } catch {
          return;
        }
        void this.fromTui(message);
      });
      ws.on('close', () => {
        if (this.ui === ws) this.ui = undefined;
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.bridge.once('listening', resolve);
      this.bridge.once('error', reject);
    });
    const port = (this.bridge.address() as AddressInfo).port;
    const args = [
      '--remote',
      `ws://127.0.0.1:${port}`,
      '--remote-auth-token-env',
      'CODEX_SESSION_TERMINAL_TOKEN',
      ...(options.model ? ['-m', options.model] : []),
      ...(this.thread ? ['resume', this.thread] : []),
    ];
    this.process = new NativeTerminal(
      options.codex.executable,
      args,
      {
        cwd: options.cwd,
        cols: options.cols,
        rows: options.rows,
        keyboard: KITTY_FLAGS,
        env: {
          ...definedEnvironment(process.env),
          TERM: 'xterm-256color',
          // The TUI copies by OSC 52, which reaches the client's terminal, only when it believes it is in SSH.
          SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
          CODEX_SESSION_TERMINAL_TOKEN: token,
        },
        ...(options.screen ? { screen: options.screen } : {}),
      },
      options.data,
      (code) => {
        void this.close();
        options.exited(code);
      },
    );
  }

  // A message of the TUI's: its requests go on to Codex, the session's own way where the session decides; its
  // answers go back to the request of Codex's it answers.
  private async fromTui(message: RpcMessage) {
    if (message.method === undefined && typeof message.id === 'number') {
      this.asked.get(message.id)?.(message);
      this.asked.delete(message.id);
      return;
    }
    if (!message.method) return;
    if (message.id === undefined || message.id === null) {
      // The service introduced itself to Codex already.
      if (message.method !== 'initialized') this.app.notify(message.method, message.params ?? {});
      return;
    }
    const reply = (answer: Omit<RpcMessage, 'id'>) =>
      this.ui?.readyState === WebSocket.OPEN &&
      this.ui.send(JSON.stringify({ id: message.id, ...answer }));
    if (message.method === 'initialize') return reply({ result: this.initialized });
    const params = this.sessionParams(message.method, message.params ?? {});
    if (message.method === 'turn/start') this.userMessage(params);
    try {
      const result = await this.app.request(message.method, params, 600_000);
      this.heard(message.method, result);
      reply({ result });
    } catch (error) {
      reply({
        error: {
          code: error instanceof RpcError ? (error.code ?? -32603) : -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  // A thread the TUI starts or takes up is the session's: with its instructions, MCP servers and the policy every
  // Codex session has, whatever the TUI asked.
  private sessionParams(method: string, params: Record<string, any>) {
    const { options } = this;
    if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork')
      return {
        ...params,
        ...(method === 'thread/resume' && this.thread ? { threadId: this.thread } : {}),
        cwd: options.cwd,
        developerInstructions: options.instructions,
        ...CODEX_POLICY,
        config: {
          ...(params.config ?? {}),
          ...CODEX_CONFIG,
          ...(options.mcp ? { mcp_servers: options.mcp } : {}),
        },
      };
    if (method === 'turn/start')
      return {
        ...params,
        ...CODEX_POLICY,
        sandbox: undefined,
        sandboxPolicy: { type: 'dangerFullAccess' },
      };
    return params;
  }

  private heard(method: string, result: any) {
    const thread = result?.thread?.id;
    if (
      typeof thread === 'string' &&
      (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') &&
      thread !== this.thread
    ) {
      this.thread = thread;
      this.options.bindThread(thread);
    }
    if (method === 'turn/start' && typeof result?.turn?.id === 'string') this.turn = result.turn.id;
  }

  // What the user typed in the TUI is the session's message, as one sent from a window is.
  private userMessage(params: Record<string, any>) {
    const text = (Array.isArray(params.input) ? params.input : [])
      .map((item: Record<string, any>) => (item?.type === 'text' ? String(item.text ?? '') : ''))
      .join('\n')
      .trim();
    if (text)
      this.options.emit({
        type: 'message.user',
        messageId: randomUuid(),
        text,
        scenario: 'chat',
      });
  }

  // What Codex tells goes to the TUI, and into the session's events.
  private fromCodex(method: string, params: Record<string, any>) {
    if (this.ui?.readyState === WebSocket.OPEN) this.ui.send(JSON.stringify({ method, params }));
    if (method === 'turn/started') {
      this.turn = params.turn?.id ?? this.turn;
      this.options.activity?.(true);
    }
    if (method === 'turn/completed') {
      this.turn = undefined;
      this.mapper.turnEnded();
      this.options.activity?.(false);
    }
    try {
      this.mapper.accept(method, params);
    } catch {
      // What the session cannot show of it, the TUI still does.
    }
  }

  // Codex asks: what the session's mode lets through is answered here, and the removal check of the user's computers
  // and everything else is the user's, in the TUI.
  private async askedByCodex(method: string, params: Record<string, any>) {
    const mode = codexMode(this.options.permissionMode);
    if (method === 'item/commandExecution/requestApproval' && mode === 'bypassPermissions') {
      const command = innerCommand(String(params.command ?? ''));
      let removal;
      try {
        removal =
          this.options.execution && command.includes('device')
            ? deviceRemoval(command, this.options.projectPath)
            : undefined;
      } catch {
        removal = undefined;
      }
      if (!removal) return { decision: 'accept' };
    }
    if (method === 'item/fileChange/requestApproval' && mode !== 'default')
      return { decision: 'accept' };
    if (method === 'item/permissions/requestApproval' && mode === 'bypassPermissions')
      return { permissions: params.permissions ?? {}, scope: 'turn' };
    if (
      method === 'mcpServer/elicitation/request' &&
      mode === 'bypassPermissions' &&
      toolCallApproval(params)
    )
      return { action: 'accept', content: {} };
    const ui = this.ui;
    if (!ui || ui.readyState !== WebSocket.OPEN) throw new RpcError('No one to answer', -32603);
    const id = this.nextAsk++;
    const answer = await new Promise<RpcMessage>((resolve) => {
      this.asked.set(id, resolve);
      ui.send(JSON.stringify({ id, method, params }));
    });
    if (answer.error) throw new RpcError(answer.error.message, answer.error.code);
    return answer.result;
  }

  // A message from elsewhere (a window, ccdt tell): into the turn under way, or as a turn of its own, as the TUI's are.
  async say(text: string, id: string) {
    if (!this.thread) throw new RpcError('Codex has no thread yet');
    const input = [{ type: 'text', text, text_elements: [] }];
    if (this.turn) {
      try {
        await this.app.request('turn/steer', {
          threadId: this.thread,
          expectedTurnId: this.turn,
          input,
          clientUserMessageId: id,
        });
        this.options.emit({ type: 'message.user', messageId: id, text, scenario: 'chat' });
        return;
      } catch {
        // The turn ended meanwhile: the message starts the next.
      }
    }
    const params = this.sessionParams('turn/start', {
      threadId: this.thread,
      input,
      clientUserMessageId: id,
    });
    this.options.emit({ type: 'message.user', messageId: id, text, scenario: 'chat' });
    const result = await this.app.request('turn/start', params);
    this.heard('turn/start', result);
  }

  get working() {
    return !!this.turn;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const resolve of this.asked.values())
      resolve({ error: { code: -32603, message: 'The terminal ended' } });
    this.asked.clear();
    this.ui?.terminate();
    this.bridge?.close();
    await Promise.all([this.process?.close(), this.app?.close()]);
  }
}

function randomUuid() {
  return globalThis.crypto.randomUUID();
}
