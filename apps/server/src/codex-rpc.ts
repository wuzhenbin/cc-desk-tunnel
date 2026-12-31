import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

// One `codex app-server` and the JSON-RPC it speaks over its standard input and output, one message a line: the
// official interface of the unmodified Codex CLI. Requests the service sends are answered in turn; what Codex sends
// unasked is a notification, or a request of its own (an approval, a question) the service answers.
export type RpcMessage = {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message: string };
};
export type RpcHandlers = {
  notification: (method: string, params: Record<string, any>) => void;
  // Gives the result, or throws for an error answer; a method the service does not know is refused so.
  request: (method: string, params: Record<string, any>) => Promise<unknown>;
  // The process ended or its output closed; `reason` says how, for the user.
  closed: (reason: string) => void;
};
export class RpcError extends Error {
  code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

// How long Codex has to answer a request of the service's before it is taken as gone.
const REQUEST_MS = 60_000;
// How long a process asked to exit is given before it is killed.
const EXIT_MS = 3000;

export class AppServer {
  private child: ChildProcessWithoutNullStreams;
  private next = 1;
  private pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private ended = false;
  private stderr = '';
  exited: Promise<void>;
  private handlers: RpcHandlers;
  constructor(
    argv: string[],
    { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv },
    handlers: RpcHandlers,
  ) {
    this.handlers = handlers;
    const [program, ...args] = argv;
    this.child = spawn(program!, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.exited = new Promise((resolve) => this.child.once('close', () => resolve()));
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4096);
    });
    this.child.on('error', (error) => this.end(error.message));
    // On `close`, once its output is read to the end: what it said last may be how the turn ended.
    this.child.on('close', (code, signal) =>
      this.end(this.stderr.trim().split('\n').at(-1) || `exited (${signal ?? code})`),
    );
    this.child.stdin.on('error', () => this.end('input closed'));
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      if (this.ended || !line.trim()) return;
      let message: RpcMessage;
      try {
        message = JSON.parse(line);
      } catch {
        // Codex writes one JSON message a line; anything else is no part of the protocol and is passed over.
        return;
      }
      this.receive(message);
    });
  }
  get pid() {
    return this.child.pid;
  }
  get running() {
    return !this.ended;
  }
  private receive(message: RpcMessage) {
    if (message.method && message.id !== undefined && message.id !== null) {
      const { id, method } = message;
      this.handlers.request(method, message.params ?? {}).then(
        (result) => this.write({ id, result: result ?? {} }),
        (error: unknown) =>
          this.write({
            id,
            error: {
              code: error instanceof RpcError ? (error.code ?? -32603) : -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
      );
      return;
    }
    if (message.method) {
      // A notification of a kind the service does not handle is no error: newer Codex adds them.
      try {
        this.handlers.notification(message.method, message.params ?? {});
      } catch (error) {
        console.error(
          'Codex notification failed:',
          message.method,
          error instanceof Error ? error.message : error,
        );
      }
      return;
    }
    if (typeof message.id !== 'number') return;
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.error)
      waiting.reject(new RpcError(message.error.message || 'Codex error', message.error.code));
    else waiting.resolve(message.result);
  }
  private write(message: RpcMessage) {
    if (this.ended) return;
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  request<T = any>(method: string, params: object = {}, ms = REQUEST_MS): Promise<T> {
    if (this.ended) return Promise.reject(new RpcError('Codex is not running'));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(`Codex did not answer ${method}`));
      }, ms);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params: params as Record<string, unknown> });
    });
  }
  notify(method: string, params: object = {}) {
    this.write({ method, params: params as Record<string, unknown> });
  }
  private end(reason: string) {
    if (this.ended) return;
    this.ended = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new RpcError(reason));
    }
    this.pending.clear();
    this.handlers.closed(reason);
  }
  // Ends the process: its input first, as a client that is done would, then a signal, then a kill.
  async close() {
    this.end('closed');
    this.child.stdin.end();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill();
      const kill = setTimeout(() => this.child.kill('SIGKILL'), EXIT_MS);
      kill.unref();
      await this.exited;
      clearTimeout(kill);
    }
  }
}

// Starts an app-server and introduces the service to it, as every client of it must before anything else.
export async function startAppServer(
  argv: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  handlers: RpcHandlers,
) {
  const app = new AppServer(argv, options, handlers);
  try {
    const initialized = await app.request<{ userAgent?: string; codexHome?: string }>(
      'initialize',
      {
        clientInfo: { name: 'cc-desk-tunnel', title: 'CC Desk Tunnel', version: '1' },
        capabilities: { experimentalApi: true },
      },
      30_000,
    );
    app.notify('initialized');
    return { app, initialized };
  } catch (error) {
    await app.close();
    throw error;
  }
}
