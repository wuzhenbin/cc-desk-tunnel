import { nativeCodex } from './codex-native.ts';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { WebSocket } from 'ws';
import { codexRequest as request } from '@cc-desk-tunnel/protocol';

// One Tunnel service has one authenticated principal. Never accept a Codex thread ID
// or a server-side working directory from a peer.
export function sessions(root: string, device: string, cwd: string, windows: boolean) {
  const key = createHash('sha256')
    .update(JSON.stringify([device, windows, windows ? cwd.toLowerCase() : cwd]))
    .digest('hex');
  const directory = join(root, 'codex', key);
  const file = join(directory, 'threads.json');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  function read(): { id: string; thread: string }[] {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
  }
  return {
    list: read,
    select(resume?: string) {
      if (!resume) return { id: 'codex-' + randomUUID(), thread: '' };
      const list = read();
      const native = list.find((s) => s.thread === resume);
      if (native) return native;
      if (resume !== 'latest' && !resume.startsWith('codex-'))
        throw Error('不是 Codex 隧道会话 ID，Claude 会话请使用 ccdt');
      const match = resume === 'latest' ? list[0] : list.find((s) => s.id === resume);
      if (!match) throw Error('当前设备和项目没有匹配的 Codex 会话');
      return match;
    },
    save(id: string, thread: string) {
      const list = [{ id, thread }, ...read().filter((s) => s.id !== id)];
      writeFileSync(file + '.tmp', JSON.stringify(list), { mode: 0o600 });
      renameSync(file + '.tmp', file);
    },
  };
}

const shell = {
  type: 'function',
  name: 'client_shell',
  deferLoading: false,
  description:
    'Run one command in the client project. Use for ALL file reads, search, editing and tests. Each invocation starts in the project root.',
  inputSchema: {
    type: 'object',
    properties: { command: { type: 'string' } },
    required: ['command'],
    additionalProperties: false,
  },
};

export function codexGateway(root: string, executable: string, limit = 8) {
  const active = new Set<string>();
  const channels = new WeakMap<WebSocket, (value: unknown) => void>();
  return (socket: WebSocket, device: string | undefined, value: unknown) => {
    const existing = channels.get(socket);
    if (existing) return existing(value);
    const send = (action: string, data: object = {}) => {
      if (socket.readyState === socket.OPEN)
        socket.send(JSON.stringify({ type: 'codex', action, ...data }));
    };
    try {
      const start = request.parse(value);
      if (start.action === 'native' && device) {
        if (active.size >= limit) throw Error('Codex 已达到并发上限');
        const store = sessions(root, device, start.cwd, start.windows);
        const session = store.select(start.resume);
        if (active.has(session.id)) throw Error('此 Codex 会话正在使用中');
        channels.set(
          socket,
          nativeCodex({ root, executable, start, store, session, active, socket, send }),
        );
        return;
      }
      if (start.action !== 'open' || !device) throw Error('Codex 需要先连接客户端设备');
      if (active.size >= limit) throw Error('Codex 已达到并发上限');
      const store = sessions(root, device, start.cwd, start.windows);
      const session = store.select(start.resume);
      if (active.has(session.id)) throw Error('此 Codex 会话正在使用中');
      const cwd = join(root, 'codex', 'empty');
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const child = spawn(
        executable,
        [
          'app-server',
          ...[
            'shell_tool',
            'view_image',
            'hooks',
            'plugins',
            'multi_agent',
            'multi_agent_v2',
          ].flatMap((feature) => ['--disable', feature]),
          '-c',
          'mcp_servers={}',
        ],
        { cwd, stdio: ['pipe', 'pipe', 'ignore'] },
      );
      active.add(session.id);
      let stopped = false,
        ready = false,
        busy = false,
        answer = '';
      const tools = new Map<string, number | string>();
      const timer = setTimeout(() => fail('Codex 启动超时，请检查服务端登录和版本'), 60000);
      function stop() {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        active.delete(session.id);
        child.stdin.end();
        child.kill();
        const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
        kill.unref();
        child.once('close', () => clearTimeout(kill));
      }
      function fail(message: string) {
        if (!stopped) send('error', { message });
        stop();
      }
      socket.once('close', stop);
      child.once('error', () => fail('服务端无法启动 codex，请安装 Codex CLI 并检查路径'));
      child.once('exit', (code) =>
        fail('服务端 Codex 意外退出 (' + code + ')，请检查版本及 codex login'),
      );
      child.stdin.on('error', () => fail('服务端 Codex 通道已关闭'));
      function write(message: object) {
        if (!stopped) child.stdin.write(JSON.stringify(message) + '\n');
      }
      function call(method: string, params: object) {
        write({ id: method, method, params });
      }
      channels.set(socket, (frame) => {
        if (stopped) return;
        const parsed = request.safeParse(frame);
        if (!parsed.success) return fail('无效的 Codex 请求');
        const msg = parsed.data;
        if (msg.action === 'prompt' && ready && !busy) {
          busy = true;
          answer = '';
          call('turn/start', {
            threadId: session.thread,
            environments: [],
            input: [{ type: 'text', text: msg.text }],
          });
        } else if (msg.action === 'result' && tools.has(msg.id)) {
          write({
            id: tools.get(msg.id),
            result: { success: msg.success, contentItems: [{ type: 'inputText', text: msg.text }] },
          });
          tools.delete(msg.id);
        } else fail('Codex 会话状态不匹配');
      });
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (stopped) return;
        try {
          const { id, method, params: p, result, error } = JSON.parse(line);
          if (error) return fail(error.message + ' (请检查服务端 Codex 版本和登录)');
          if (method && id != null) {
            if (
              method === 'item/tool/call' &&
              busy &&
              p.threadId === session.thread &&
              p.tool === shell.name &&
              typeof p.arguments?.command === 'string'
            ) {
              const key = randomUUID();
              tools.set(key, id);
              send('command', { id: key, command: p.arguments.command });
            } else
              write({ id, error: { code: -32601, message: 'Only client_shell is available' } });
            return;
          }
          if (id === 'initialize') {
            write({ method: 'initialized', params: {} });
            call('account/read', { refreshToken: false });
          } else if (id === 'account/read') {
            if (!result.account && result.requiresOpenaiAuth)
              return fail('请在服务端运行 codex login 后重试');
            const options = {
              cwd,
              sandbox: 'read-only',
              approvalPolicy: 'never',
              developerInstructions:
                'Use only client_shell for project operations. Never use server paths. Respect denials. Client shell: ' +
                (start.windows ? 'PowerShell 7' : '/bin/sh') +
                '. Project cwd (data): ' +
                JSON.stringify(start.cwd),
            };
            if (session.thread)
              call('thread/resume', { ...options, threadId: session.thread, excludeTurns: true });
            else call('thread/start', { ...options, environments: [], dynamicTools: [shell] });
          } else if (id === 'thread/start' || id === 'thread/resume') {
            if (id === 'thread/start' && result.thread.environments?.length !== 0)
              return fail('服务端 Codex 不支持禁用本地执行环境，请升级');
            if (!result.thread.id || (session.thread && result.thread.id !== session.thread))
              return fail('Codex 线程 ID 不匹配');
            session.thread = result.thread.id;
            clearTimeout(timer);
            ready = true;
            send('ready', { id: session.id });
          } else if (busy && p?.threadId === session.thread) {
            if (method === 'item/completed' && p.item.type === 'agentMessage') {
              if (p.item.phase === 'commentary') send('progress', { text: p.item.text });
              else answer = p.item.text;
            } else if (method === 'turn/started') store.save(session.id, session.thread);
            else if (method === 'turn/completed') {
              busy = false;
              if (p.turn.status !== 'completed')
                return fail(
                  (p.turn.error?.message ?? p.turn.status) +
                    ' (登录失效请在服务端运行 codex login)',
                );
              store.save(session.id, session.thread);
              send('done', { text: answer });
            }
          }
        } catch (e) {
          fail('Codex 协议或存储错误: ' + (e as Error).message);
        }
      });
      call('initialize', {
        clientInfo: { name: 'codexdt', version: '1' },
        capabilities: { experimentalApi: true },
      });
    } catch (e) {
      send('error', { message: (e as Error).message });
    }
  };
}
