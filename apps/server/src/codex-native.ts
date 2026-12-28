import {
  discovery,
  threadMethods,
  notifications,
  preferences,
  preferenceWrite,
  historyPage,
  editableSettings,
  clientPlatform,
  windowsConfigResponse,
  clientInstructions,
  clientResumeContext,
  clientOnlyArgs,
  shell,
} from './codex-capabilities.ts';
import { spawn } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { WebSocket, WebSocketServer } from 'ws';
import { codexRequest, packets, receiver } from '@cc-desk-tunnel/protocol';
import type { sessions } from './codex.ts';
import { codexWords } from './codex-words.ts';

type Store = ReturnType<typeof sessions>;
type Options = {
  root: string;
  executable: string;
  start: { cwd: string; windows: boolean; yolo: boolean; language?: string };
  store: Store;
  session: ReturnType<Store['select']>;
  active: Set<string>;
  // Called once when this session ends, however it ends.
  onStop?: () => void;
  // Each child process's exit, for the service to wait on when it closes.
  watch?: (exited: Promise<unknown>) => void;
  socket: WebSocket;
  send: (action: string, data?: object) => void;
  terminal?: { reply: (message: Rpc) => void; stopped: () => void };
};
type Rpc = {
  id?: string | number;
  method?: string;
  params?: Record<string, any>;
  result?: any;
  error?: { code?: number; message: string };
};
const readOnly = new Set([
  ...discovery,
  'thread/search',
  'account/read',
  'account/rateLimits/read',
  'account/bedrock/checkGovCloudRequirements',
  'modelProvider/list',
  'model/list',
  'config/read',
  'configRequirements/read',
  'collaborationMode/list',
  'thread/list',
  'thread/loaded/list',
  'thread/read',
  'thread/turns/list',
  'thread/items/list',
]);
const scoped = new Set([
  ...threadMethods,
  'turn/start',
  'turn/interrupt',
  'turn/steer',
  'thread/compact/start',
  'thread/name/set',
  'thread/unsubscribe',
  'thread/rollback',
  'thread/settings/update',
  'thread/readState/update',
  'thread/backgroundTerminals/list',
]);
const safeConfig = [
  ...preferences,
  'model',
  'model_provider',
  'model_context_window',
  'model_reasoning_effort',
  'model_reasoning_summary',
  'model_verbosity',
  'service_tier',
  'web_search',
];
const terminalMethods = new Set([
  'account/read',
  'account/rateLimits/read',
  'model/list',
  'modelProvider/list',
  'modelProvider/capabilities/read',
  'config/read',
  // /model and /theme save their choice here; preferenceWrite still limits the keys.
  'config/value/write',
  'config/batchWrite',
  'configRequirements/read',
  'collaborationMode/list',
  'experimentalFeature/list',
  'thread/start',
  'thread/resume',
  'thread/list',
  'thread/search',
  'thread/loaded/list',
  'thread/read',
  'thread/turns/list',
  'thread/items/list',
  'thread/items/read',
  'thread/name/set',
  'thread/unsubscribe',
  'turn/start',
  'turn/interrupt',
  'turn/steer',
  'thread/compact/start',
  'thread/rollback',
]);

// The official TUI normally has administrative access to an app-server. Expose
// only project-scoped conversations. Never proxy arbitrary file/config or
// execution RPCs, thread paths, or a client-supplied executor URL.
// Any string in a value that names a file: absolute, home-relative or a file URL, on either system.
export function carriesPath(value: unknown): boolean {
  if (typeof value === 'string')
    return /^(?:[a-zA-Z]:[\\/]|[\\/]|~[\\/]?|file:)/.test(value.trim());
  if (Array.isArray(value)) return value.some(carriesPath);
  if (value && typeof value === 'object') return Object.values(value).some(carriesPath);
  return false;
}

// What the server's own TUI is told of a thread's directories. Its header box names the thread's cwd: the server's
// empty directory, where it runs, as ccdt's header names the server's. The footer under its composer names the cwd of
// the thread's sole environment, which it keeps as text: the client's directory, as the client wrote it. That
// environment is only shown; the app-server's thread holds none, and nothing runs in it.
export function terminalEnvironments(client: { cwd: string }) {
  return [{ environmentId: 'codexdt', cwd: client.cwd, runtimeWorkspaceRoots: [client.cwd] }];
}

export function nativeCodex({
  root,
  executable,
  start,
  store,
  session,
  active,
  onStop,
  watch,
  socket,
  send,
  terminal,
}: Options) {
  const say = codexWords(start.language);
  const cwd = join(root, 'codex', 'empty');
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('hex');
  const relay = terminal
    ? undefined
    : new WebSocketServer({
        host: '127.0.0.1',
        port: 0,
        verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) =>
          req.headers.authorization === 'Bearer ' + token && !req.headers.origin,
      });
  const app = spawn(
    executable,
    terminal
      ? ['app-server', ...clientOnlyArgs]
      : [
          'app-server',
          '--enable',
          'subagent_thread_environments',
          '--enable',
          'multi_environment_mcp',
        ],
    { cwd, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  watch?.(new Promise((resolve) => app.once('close', resolve)));
  const lines = createInterface({ input: app.stdout });
  const owned = new Map<string, string>();
  const locked = new Set([session.id]);
  active.add(session.id);
  let executor: WebSocket | undefined,
    closed = false,
    initialized = false;
  let init: Rpc | undefined;
  let assigned = !!session.thread;
  const environmentId = 'codexdt';
  const environments = terminal ? [] : [{ environmentId, cwd: start.cwd }];
  const displayCwd = terminal ? cwd : start.cwd;
  const shownEnvironments = terminal ? terminalEnvironments(start) : undefined;
  // A thread as the client is told it: its cwd, and for the server TUI its shown environment.
  function shown<T extends { cwd?: string; environments?: unknown }>(thread: T) {
    thread.cwd = displayCwd;
    if (shownEnvironments) thread.environments = shownEnvironments;
    return thread;
  }
  const clientTools = new Map<string, Rpc>();
  const pending = new Map<string | number, { method: string; target?: string }>();
  const pages = new Map<string | number, ReturnType<typeof historyPage>>();
  const binding = new Map<string, Rpc>();
  const children = new Map<string, string>();
  const skillPaths = new Set<string>();
  const marketplaces = new Set<string>();
  const knownSkills = new Set<string>();
  const approvals = new Set<number | string>();
  const timer = setTimeout(() => stop(say('service:codex.remoteTimeout')), 45000);
  // A tunnel that takes less than is sent holds the rest here: past HIGH bytes waiting on the socket, the
  // app-server's output and the executor are paused until it is down to LOW.
  const HIGH = 8 * 1024 * 1024,
    LOW = 1024 * 1024;
  let draining: NodeJS.Timeout | undefined;
  function throttle() {
    if (draining || closed || socket.bufferedAmount < HIGH) return;
    lines.pause();
    executor?.pause();
    draining = setInterval(() => {
      if (!closed && socket.bufferedAmount >= LOW) return;
      clearInterval(draining);
      draining = undefined;
      if (closed) return;
      lines.resume();
      executor?.resume();
    }, 20);
  }
  function stop(message?: string) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearInterval(draining);
    if (message) send('error', { message });
    for (const id of locked) active.delete(id);
    onStop?.();
    executor?.terminate();
    relay?.close();
    app.stdin.end();
    app.kill();
    const kill = setTimeout(() => app.kill('SIGKILL'), 3000).unref();
    app.once('close', () => clearTimeout(kill));
    terminal?.stopped();
  }
  socket.once('close', () => stop());
  app.on('error', () => stop(say('service:codex.appServer')));
  app.on('exit', () => stop(say('service:codex.appExited')));
  app.stdin.on('error', () => stop(say('service:codex.inputClosed')));
  relay?.on('error', () => stop(say('service:codex.cannotReach')));
  relay?.on('listening', () => {
    if (!closed) send('native', { id: session.id, thread: session.thread });
  });
  relay?.on('connection', (ws) => {
    if (closed || executor) {
      ws.terminate();
      return;
    }
    executor = ws;
    ws.on('message', (raw, binary) => {
      for (const part of packets('executor', raw as Buffer, binary)) send('packet', part);
      throttle();
    });
    ws.on('error', () => stop(say('service:codex.executorFailed')));
    ws.on('close', () => stop(say('service:codex.executorClosed')));
  });
  function write(m: Rpc) {
    if (!closed) app.stdin.write(JSON.stringify(m) + '\n');
  }
  function reply(m: Rpc) {
    if (closed) return;
    if (terminal) terminal.reply(m);
    else {
      for (const part of packets('rpc', Buffer.from(JSON.stringify(m)))) send('packet', part);
      throttle();
    }
  }
  function toolResult(id: Rpc['id'], success: boolean, text: string) {
    write({ id, result: { success, contentItems: [{ type: 'inputText', text }] } });
  }
  function runClientTool(m: Rpc) {
    const command = m.params?.arguments?.command;
    if (typeof command !== 'string' || !command.trim() || command.length > 24000)
      return toolResult(m.id, false, 'Invalid client command');
    if (clientTools.size > 0) return toolResult(m.id, false, 'Client is running another command');
    const id = randomUUID();
    clientTools.set(id, m);
    send('command', { id, command });
  }
  function project() {
    return new Map([...store.list().map(({ thread, id }) => [thread, id] as const), ...owned]);
  }
  function request(m: Rpc) {
    const { method, id } = m;
    const p = m.params ?? {};
    if (id === undefined) return;
    if (!method) {
      if (approvals.delete(id)) write({ id, result: m.result, error: m.error });
      return;
    }
    const refuse = (message: string) => reply({ id, error: { code: -32601, message } });
    if (
      (typeof id !== 'number' && typeof id !== 'string') ||
      String(id).startsWith('dt:') ||
      pending.has(id)
    )
      return refuse('Invalid request ID');
    if (method === 'initialize' && !init && !initialized) {
      init = m;
      write({
        method,
        id,
        params: {
          clientInfo: { name: 'codexdt', version: '1' },
          capabilities: { experimentalApi: true },
        },
      });
      return;
    }
    if (!initialized) return refuse('Not initialized');
    if (terminal && method === 'skills/list')
      return reply({ id, result: { data: [{ cwd: displayCwd, skills: [], errors: [] }] } });
    if (terminal && !terminalMethods.has(method))
      return refuse(say('service:codex.terminalUnsupported', { method }));
    const target = p.threadId;
    if (target != null && !project().has(target)) return refuse(say('service:codex.notInProject'));
    if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') {
      if (method !== 'thread/start') {
        const key = project().get(target);
        if (!key) return refuse(say('service:codex.notInProject'));
        if (method === 'thread/resume') {
          if (active.has(key) && !locked.has(key)) return refuse(say('service:codex.taken'));
          active.add(key);
          locked.add(key);
        }
      }
      const tools = Array.isArray(p.dynamicTools)
        ? p.dynamicTools.filter(
            (t) =>
              (t.type === 'function' && /^client_mcp_[a-zA-Z0-9_-]+$/.test(t.name)) ||
              (t.type === 'namespace' && t.name === 'codex_tui'),
          )
        : [];
      m.params = {
        cwd,
        model: p.model,
        serviceTier: p.serviceTier,
        sandbox: !terminal && start.yolo ? 'danger-full-access' : 'read-only',
        approvalPolicy: terminal || start.yolo ? 'never' : 'on-request',
        ...(terminal ? { developerInstructions: clientInstructions(start) } : {}),
        ...(method === 'thread/start'
          ? {
              environments,
              historyMode: p.historyMode,
              ephemeral: p.ephemeral,
              dynamicTools: terminal ? [shell] : tools,
              threadSource: 'user',
            }
          : {
              threadId: target,
              excludeTurns: p.excludeTurns,
              ...(method === 'thread/fork'
                ? { beforeTurnId: p.beforeTurnId, lastTurnId: p.lastTurnId }
                : { initialTurnsPage: p.initialTurnsPage }),
            }),
      };
    } else if (scoped.has(method)) {
      if (!owned.has(target)) return refuse(say('service:codex.resumeFirst'));
      if (terminal && method === 'turn/interrupt') {
        for (const [id, tool] of clientTools) {
          if (tool.params?.threadId !== target) continue;
          clientTools.delete(id);
          // The app-server still waits on its item/tool/call; answer it, or the turn hangs.
          toolResult(tool.id, false, 'Interrupted by the user');
          send('interrupt', { id });
        }
      }
      if (method === 'thread/prepareApprovedPlan') delete p.attachmentPath;
      // The server's app-server would read a path in an attachment from the server's own disk.
      if (method === 'thread/attachment/add' && carriesPath(p.payload))
        return refuse(say('service:codex.attachmentPath'));
      // As thread/settings/update: no server cwd, writable roots or external sandbox from the client.
      if (method === 'turn/settings/update')
        m.params = { ...p, ...editableSettings(p, say), cwd: undefined, environments };
      if (method === 'thread/settings/update') {
        m.params = {
          threadId: target,
          ...editableSettings(p, say),
          serviceTier: p.serviceTier,
          environments,
          model: p.model,
          effort: p.effort,
          summary: p.summary,
          personality: p.personality,
          collaborationMode: p.collaborationMode,
        };
      }
      if (
        ['turn/start', 'turn/steer', 'thread/queue/add', 'thread/queue/update'].includes(method)
      ) {
        if (
          !Array.isArray(p.input) ||
          p.input.some(
            (i: any) =>
              !['text', 'image', 'audio', 'mention'].includes(i.type) &&
              !(i.type === 'skill' && skillPaths.has(i.path)),
          )
        )
          return refuse(say('service:codex.textOnly'));
        m.params = {
          threadId: target,
          input: p.input,
          expectedTurnId: p.expectedTurnId,
          clientUserMessageId: p.clientUserMessageId,
          queuedSubmissionId: p.queuedSubmissionId,
          ...(method === 'turn/start'
            ? {
                environments,
                model: p.model,
                effort: p.effort,
                summary: p.summary,
                serviceTier: p.serviceTier,
                personality: p.personality,
                collaborationMode: p.collaborationMode,
              }
            : {}),
        };
      }
    } else if (readOnly.has(method)) {
      const ids = project();
      if (
        method.startsWith('thread/') &&
        !['thread/loaded/list', 'thread/list', 'thread/search'].includes(method) &&
        !ids.has(target)
      )
        return refuse(say('service:codex.notInProject'));
      if (method === 'thread/list' || method === 'thread/search') {
        const selected = [...ids.keys()].filter(
          (key) =>
            (!p.includedThreadIds || p.includedThreadIds.includes(key)) &&
            !p.excludedThreadIds?.includes(key),
        );
        const page = historyPage(selected, p, say);
        if (!page.query.includedThreadIds.length)
          return reply({
            id,
            result: { data: [], nextCursor: null, backwardsCursor: null, readStates: null },
          });
        pages.set(id, page);
        m.params = page.query;
      }
      if (['skills/list', 'hooks/list', 'plugin/list', 'plugin/installed'].includes(method))
        m.params = method === 'hooks/list' && target ? { threadId: target } : { ...p, cwds: [cwd] };
      if (method === 'skills/config/write' && (!p.path || !knownSkills.has(p.path)))
        return refuse(say('service:codex.knownSkills'));
      // Plugins are installed in Codex on the server itself, not from a client: their MCP servers run there.
      if (method === 'plugin/read' && p.marketplacePath && !marketplaces.has(p.marketplacePath))
        return refuse(say('service:codex.unknownMarket'));
      if (method === 'permissionProfile/list') m.params = { ...p, cwd };
      if (method === 'config/value/write' || method === 'config/batchWrite') {
        if (!preferenceWrite(method, p)) return refuse(say('service:codex.preferencesOnly'));
      }
      if (method === 'config/read') m.params = { cwd, includeLayers: false };
      if (method === 'account/read') m.params = { refreshToken: false };
    } else return refuse(say('service:codex.unsupported', { method }));
    pending.set(id, { method, target });
    write({ id, method: method === 'thread/search' ? 'thread/list' : method, params: m.params });
  }
  function response(m: Rpc) {
    const { id, method, result, params: p } = m;
    if (id === init?.id && init && !initialized) {
      if (m.error) return stop(m.error.message);
      init = { ...m, result: clientPlatform(result, !terminal && start.windows) };
      write({ method: 'initialized', params: {} });
      if (terminal) {
        write({ id: 'dt:account', method: 'account/read', params: { refreshToken: false } });
        return;
      }
      const address = relay?.address();
      if (!address || typeof address === 'string') return stop(say('service:codex.noPort'));
      write({
        id: 'dt:add',
        method: 'environment/add',
        params: {
          environmentId,
          execServerUrl: 'ws://127.0.0.1:' + address.port,
          authBearerToken: token,
        },
      });
      return;
    }
    if (id === 'dt:account') {
      if (m.error) return stop(m.error.message);
      if (!result.account && result.requiresOpenaiAuth)
        return stop(say('service:codex.loginServer'));
      initialized = true;
      clearTimeout(timer);
      reply(init!);
      return;
    }
    if (id === 'dt:add' || id === 'dt:info') {
      if (m.error)
        return stop(say('service:codex.environmentFailed', { message: m.error.message }));
      if (id === 'dt:add')
        write({ id: 'dt:info', method: 'environment/info', params: { environmentId } });
      else {
        if (!executor || !init) return stop(say('service:codex.executorUnavailable'));
        write({ id: 'dt:account', method: 'account/read', params: { refreshToken: false } });
      }
      return;
    }
    if (typeof id === 'string' && binding.has(id)) {
      const original = binding.get(id)!;
      binding.delete(id);
      if (m.error) return stop(m.error.message);
      if (terminal && id.startsWith('dt:bind:')) {
        const contextId = 'dt:context:' + randomUUID();
        binding.set(contextId, original);
        write({
          id: contextId,
          method: 'thread/inject_items',
          params: clientResumeContext(original.result.thread.id),
        });
        return;
      }
      reply(original);
      return;
    }
    if (method) {
      if (method === 'thread/started' && p?.thread) {
        const t = p.thread;
        if (!owned.has(t.id) && owned.has(t.parentThreadId)) {
          const key = 'codex-' + randomUUID();
          children.set(t.id, t.parentThreadId);
          owned.set(t.id, key);
          locked.add(key);
          active.add(key);
        }
        if (!owned.has(t.id)) return;
        shown(t);
        return reply(m);
      }
      if (p?.threadId && !owned.has(p.threadId)) return;
      if (method === 'thread/settings/updated' && p?.threadSettings) shown(p.threadSettings);
      if ((method === 'turn/started' || method === 'turn/completed') && !children.has(p?.threadId))
        store.save(owned.get(p!.threadId)!, p!.threadId);
      if (id != null) {
        if (terminal) {
          if (method !== 'item/tool/call' || p?.tool !== shell.name || !owned.has(p?.threadId))
            return write({
              id,
              error: { code: -32601, message: 'Only client_shell is available' },
            });
          return runClientTool(m);
        }
        if (
          !p?.threadId ||
          (!method.startsWith('item/') && method !== 'mcpServer/elicitation/request')
        )
          return write({ id, error: { message: 'Unsupported request', code: -32601 } });
        approvals.add(id);
      } else if (!p?.threadId && !notifications.has(method)) return;
      reply(m);
      return;
    }
    if (id == null) return;
    const info = pending.get(id);
    pending.delete(id);
    if (!info) return;
    const page = pages.get(id);
    pages.delete(id);
    if (m.error) {
      // A resume that failed holds no thread: free the lock taken for it in request().
      if (info.method === 'thread/resume' && info.target && !owned.has(info.target)) {
        const key = project().get(info.target);
        if (key && key !== session.id) {
          active.delete(key);
          locked.delete(key);
        }
      }
      return reply(m);
    }
    if (info.method === 'skills/list' || info.method === 'hooks/list') {
      for (const row of result.data) {
        row.cwd = start.cwd;
        for (const skill of row.skills ?? []) {
          // The Windows TUI decodes local icons as native AbsolutePathBuf values.
          // Keep the skill path intact for selection and settings on the server.
          if (start.windows && skill.interface) {
            delete skill.interface.iconSmall;
            delete skill.interface.iconLarge;
          }
          knownSkills.add(skill.path);
          if (skill.enabled) skillPaths.add(skill.path);
          else skillPaths.delete(skill.path);
        }
      }
    }
    if (info.method === 'plugin/list' || info.method === 'plugin/installed') {
      for (const market of result.marketplaces ?? []) {
        if (market.path) marketplaces.add(market.path);
      }
    }
    if (info.method === 'thread/unsubscribe' && info.target && result.status === 'unsubscribed') {
      const key = owned.get(info.target);
      if (key) {
        active.delete(key);
        locked.delete(key);
        owned.delete(info.target);
      }
    }
    if (info.method === 'account/read' && !result.account && result.requiresOpenaiAuth)
      return stop(say('service:codex.loginServer'));
    // A server TUI parses the path with the server's own rules: only a Windows TUI gets a Windows path.
    if (
      !terminal &&
      start.windows &&
      (info.method === 'config/value/write' || info.method === 'config/batchWrite')
    )
      windowsConfigResponse(result);
    if (info.method === 'config/read') {
      m.result = {
        config: Object.fromEntries(safeConfig.map((k) => [k, result.config[k]])),
        origins: {},
        layers: null,
      };
    }
    if (['thread/start', 'thread/resume', 'thread/fork'].includes(info.method)) {
      const thread = result.thread;
      if (
        info.method === 'thread/start' &&
        (terminal
          ? thread.environments?.length !== 0
          : thread.environments?.[0]?.environmentId !== environmentId)
      )
        return stop(say('service:codex.noClientEnvironment'));
      if (info.method === 'thread/resume' && info.target !== thread.id)
        return stop(say('service:codex.sessionMismatch'));
      const key = project().get(thread.id) ?? (!assigned ? session.id : 'codex-' + randomUUID());
      assigned = true;
      active.add(key);
      locked.add(key);
      owned.set(thread.id, key);
      result.cwd = displayCwd;
      if (info.method !== 'thread/start') {
        shown(thread);
        const bindId = 'dt:bind:' + randomUUID();
        binding.set(bindId, m);
        write({
          id: bindId,
          method: 'thread/settings/update',
          params: { threadId: thread.id, environments },
        });
        return;
      }
    }
    if (result?.thread) shown(result.thread);
    if (page) {
      const ids = project();
      result.data = result.data.filter((t: any) => ids.has(t.id)).map((t: any) => shown({ ...t }));
      result.readStates = null;
      result.backwardsCursor = null;
      result.nextCursor = page.next(result.nextCursor);
      if (info.method === 'thread/search')
        result.data = result.data.map((thread: any) => ({ thread, snippet: thread.preview }));
    }
    if (info.method === 'thread/loaded/list')
      result.data = result.data.filter((key: string) => owned.has(key));
    reply(m);
  }
  lines.on('line', (line) => {
    if (!closed)
      try {
        response(JSON.parse(line));
      } catch (e) {
        stop((e as Error).message);
      }
  });
  const receive = receiver((lane, data, binary) => {
    if (lane === 'rpc') request(JSON.parse(data.toString()));
    else if (executor?.readyState === WebSocket.OPEN) executor.send(data, { binary });
    else stop(say('service:codex.notConnected'));
  });
  const fromTunnel = (raw: unknown) => {
    if (closed) return;
    try {
      const frame = codexRequest.parse(raw);
      if (terminal && frame.action === 'result') {
        const tool = clientTools.get(frame.id);
        if (tool) {
          clientTools.delete(frame.id);
          toolResult(tool.id, frame.success, frame.text);
        }
        return;
      }
      if (terminal) return stop(say('service:codex.badTerminalRequest'));
      if (frame.action !== 'packet') return stop(say('service:codex.badRemoteRequest'));
      receive(frame);
    } catch {
      stop(say('service:codex.remoteProtocol'));
    }
  };
  return Object.assign(fromTunnel, { fromTerminal: request, close: stop });
}
