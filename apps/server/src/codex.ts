import { nativeCodex } from './codex-native.ts';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { WebSocket } from 'ws';
import { codexRequest as request } from '@cc-desk-tunnel/protocol';
import { hostedCodex } from './codex-terminal.ts';
import {
  clientResumeContext,
  clientInstructions,
  clientOnlyArgs,
  shell,
} from './codex-capabilities.ts';
import { codexWords, type Say } from './codex-words.ts';

// One Tunnel service has one authenticated principal. Never accept a Codex thread ID
// or a server-side working directory from a peer.
export function sessions(
  root: string,
  device: string,
  cwd: string,
  windows: boolean,
  hosted = false,
  say: Say = codexWords(),
) {
  const key = createHash('sha256')
    .update(JSON.stringify([device, windows, windows ? cwd.toLowerCase() : cwd]))
    .digest('hex');
  const directory = join(root, 'codex', key);
  const file = join(directory, 'threads.json');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  function read(): { id: string; thread: string; hosted?: boolean }[] {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
  }
  return {
    list: () => read().filter((entry) => !hosted || entry.hosted),
    select(resume?: string) {
      if (!resume) return { id: 'codex-' + randomUUID(), thread: '' };
      const list = read();
      const byThread = list.find((s) => s.thread === resume);
      if (!byThread && resume !== 'latest' && !resume.startsWith('codex-'))
        throw Error(say('service:codex.notCodexId'));
      // The latest session this mode can continue: a full-screen terminal takes only hosted ones.
      const latest = hosted ? list.find((s) => s.hosted) : list[0];
      const match = byThread ?? (resume === 'latest' ? latest : list.find((s) => s.id === resume));
      if (!match) throw Error(say('service:codex.noMatch'));
      if (hosted && !match.hosted) throw Error(say('service:codex.oldMode'));
      return match;
    },
    save(id: string, thread: string, terminal = hosted) {
      const previous = read();
      const hostedThread = terminal || previous.find((entry) => entry.id === id)?.hosted;
      const list = [
        { id, thread, hosted: hostedThread || undefined },
        ...previous.filter((s) => s.id !== id),
      ];
      writeFileSync(file + '.tmp', JSON.stringify(list), { mode: 0o600 });
      renameSync(file + '.tmp', file);
    },
  };
}

export function codexGateway(root: string, executable: string, limit = 8) {
  // `active` locks threads (one session each); `running` counts sessions against the limit, each with how it
  // stops; `exits` are the child processes' exits that close() waits for.
  const active = new Set<string>();
  const running = new Map<object, () => void>();
  const exits = new Set<Promise<unknown>>();
  const watch = (exited: Promise<unknown>) => {
    exits.add(exited);
    void exited.finally(() => exits.delete(exited));
  };
  const channels = new WeakMap<WebSocket, (value: unknown) => void>();
  const gateway = (socket: WebSocket, device: string | undefined, value: unknown) => {
    const existing = channels.get(socket);
    if (existing) return existing(value);
    let say = codexWords();
    const send = (action: string, data: object = {}) => {
      if (socket.readyState === socket.OPEN)
        socket.send(JSON.stringify({ type: 'codex', action, ...data }));
    };
    try {
      const start = request.parse(value);
      if ('language' in start) say = codexWords(start.language);
      const own = {};
      let handler: ((value: unknown) => void) | undefined;
      // A socket whose session ended may open another one.
      const onStop = () => {
        running.delete(own);
        if (channels.get(socket) === handler) channels.delete(socket);
      };
      if ((start.action === 'native' || start.action === 'terminal') && device) {
        if (running.size >= limit) throw Error(say('service:codex.limit'));
        const store = sessions(
          root,
          device,
          start.cwd,
          start.windows,
          start.action === 'terminal',
          say,
        );
        const session = store.select(start.resume);
        if (active.has(session.id)) throw Error(say('service:codex.inUse'));
        running.set(own, () => {});
        const options = { root, executable, store, session, active, onStop, watch, socket, send };
        const opened =
          start.action === 'terminal'
            ? hostedCodex({ ...options, start })
            : nativeCodex({ ...options, start });
        handler = opened;
        if (running.has(own)) {
          running.set(own, () => opened.close());
          channels.set(socket, opened);
        }
        return;
      }
      if (start.action !== 'open' || !device) throw Error(say('service:codex.needsDevice'));
      if (running.size >= limit) throw Error(say('service:codex.limit'));
      const store = sessions(root, device, start.cwd, start.windows, false, say);
      const session = store.select(start.resume);
      if (active.has(session.id)) throw Error(say('service:codex.inUse'));
      const newThread = !session.thread;
      const cwd = join(root, 'codex', 'empty');
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const child = spawn(executable, ['app-server', ...clientOnlyArgs], {
        cwd,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      active.add(session.id);
      running.set(own, () => stop());
      watch(new Promise((resolve) => child.once('close', resolve)));
      let stopped = false,
        ready = false,
        busy = false,
        answer = '';
      const tools = new Map<string, number | string>();
      const timer = setTimeout(() => fail(say('service:codex.startTimeout')), 60000);
      function stop() {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        active.delete(session.id);
        onStop();
        child.stdin.end();
        child.kill();
        const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
        kill.unref();
        child.once('close', () => clearTimeout(kill));
      }
      function markReady() {
        clearTimeout(timer);
        ready = true;
        send('ready', { id: session.id });
      }
      function fail(message: string) {
        if (!stopped) send('error', { message });
        stop();
      }
      socket.once('close', stop);
      child.once('error', () => fail(say('service:codex.cannotStart')));
      child.once('exit', (code) => fail(say('service:codex.exited', { code: String(code) })));
      child.stdin.on('error', () => fail(say('service:codex.channelClosed')));
      function write(message: object) {
        if (!stopped) child.stdin.write(JSON.stringify(message) + '\n');
      }
      function call(method: string, params: object) {
        write({ id: method, method, params });
      }
      handler = (frame) => {
        if (stopped) return;
        const parsed = request.safeParse(frame);
        if (!parsed.success) return fail(say('service:codex.badRequest'));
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
        } else fail(say('service:codex.stateMismatch'));
      };
      channels.set(socket, handler);
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (stopped) return;
        try {
          const { id, method, params: p, result, error } = JSON.parse(line);
          if (error) return fail(say('service:codex.checkVersion', { message: error.message }));
          if (method && id != null) {
            if (
              method === 'item/tool/call' &&
              busy &&
              p.threadId === session.thread &&
              p.tool === shell.name &&
              typeof p.arguments?.command === 'string' &&
              p.arguments.command.length <= 24000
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
              return fail(say('service:codex.login'));
            const options = {
              cwd,
              model: start.model,
              sandbox: 'read-only',
              approvalPolicy: 'never',
              developerInstructions: clientInstructions(start),
            };
            if (session.thread)
              call('thread/resume', { ...options, threadId: session.thread, excludeTurns: true });
            else call('thread/start', { ...options, environments: [], dynamicTools: [shell] });
          } else if (id === 'thread/start' || id === 'thread/resume') {
            if (id === 'thread/start' && result.thread.environments?.length !== 0)
              return fail(say('service:codex.noDisable'));
            if (!result.thread.id || (session.thread && result.thread.id !== session.thread))
              return fail(say('service:codex.threadMismatch'));
            session.thread = result.thread.id;
            if (id === 'thread/resume')
              return call('thread/inject_items', clientResumeContext(result.thread.id));
            markReady();
          } else if (id === 'thread/inject_items') {
            markReady();
          } else if (busy && p?.threadId === session.thread) {
            if (method === 'item/completed' && p.item.type === 'agentMessage') {
              if (p.item.phase === 'commentary') send('progress', { text: p.item.text });
              else answer = p.item.text;
            } else if (method === 'turn/started') store.save(session.id, session.thread, newThread);
            else if (method === 'turn/completed') {
              busy = false;
              if (p.turn.status !== 'completed')
                return fail(
                  say('service:codex.loginExpired', {
                    message: p.turn.error?.message ?? p.turn.status,
                  }),
                );
              store.save(session.id, session.thread, newThread);
              send('done', { text: answer });
            }
          }
        } catch (e) {
          fail(say('service:codex.protocol', { message: (e as Error).message }));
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
  // The service closing: every session stops, and their processes have exited when this resolves.
  return Object.assign(gateway, {
    async close() {
      for (const stop of [...running.values()]) stop();
      await Promise.all([...exits]);
    },
  });
}
