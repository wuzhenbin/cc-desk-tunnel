// Client-owned operations must see the actual project, even when the Codex
// account belongs to a different OS. The local app-server never runs model turns.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import { createInterface } from 'node:readline';
import { t } from './i18n.mjs';

const mime = {
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
};
async function contents(path, limit) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw Error(t('cli:codex.attachmentTooLarge'));
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function projectInput(item, skills) {
  if (item.type === 'localImage' || item.type === 'localAudio') {
    const type = item.type === 'localImage' ? 'image' : 'audio';
    const media = mime[extname(item.path).toLowerCase()];
    if (!media?.startsWith(type + '/')) throw Error(t('cli:codex.attachmentType'));
    const bytes = await contents(item.path, 24 * 1024 * 1024);
    return {
      type,
      detail: item.detail,
      url: 'data:' + media + ';base64,' + bytes.toString('base64'),
    };
  }
  if (item.type === 'skill' && skills.has(item.path)) {
    const skill = skills.get(item.path);
    if (!skill.enabled) throw Error(t('cli:codex.skillDisabled'));
    const body = await contents(skill.path, 1024 * 1024);
    return {
      type: 'text',
      text:
        '<skill>\n<name>' +
        skill.name +
        '</name>\n<path>' +
        skill.path +
        '</path>\n' +
        body.toString('utf8') +
        '\n</skill>',
      text_elements: [],
    };
  }
  return item;
}

function localApp(file, prefix, env, notify, onEnd = () => {}) {
  const child = spawn(file, [...prefix, 'app-server'], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const requests = new Map();
  let seq = 0,
    ended = false;
  function write(m) {
    if (!ended) child.stdin.write(JSON.stringify(m) + '\n');
  }
  function close() {
    if (ended) return;
    ended = true;
    for (const waiter of requests.values()) waiter.reject(Error(t('cli:codex.localClosed')));
    requests.clear();
    onEnd();
    child.stdin.end();
    child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    child.once('close', () => clearTimeout(timer));
  }
  child.on('error', close);
  child.on('exit', close);
  child.stdin.on('error', close);
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const m = JSON.parse(line);
      if (m.method) {
        if (m.id != null)
          write({ id: m.id, error: { code: -32601, message: 'Local background request denied' } });
        else notify(m);
        return;
      }
      const waiter = requests.get(m.id);
      if (!waiter) return;
      requests.delete(m.id);
      if (m.error) waiter.reject(Error(m.error.message));
      else waiter.resolve(m.result);
    } catch {
      close();
    }
  });
  function call(method, params) {
    if (ended) return Promise.reject(Error(t('cli:codex.localClosed')));
    const id = ++seq;
    const pending = Promise.withResolvers();
    requests.set(id, pending);
    write({ id, method, params });
    const timer = setTimeout(
      () => {
        requests.delete(id);
        pending.reject(Error(t('cli:codex.callTimeout', { method })));
      },
      method === 'mcpServer/tool/call' ? 300000 : 15000,
    );
    return pending.promise.finally(() => clearTimeout(timer));
  }
  const ready = call('initialize', {
    clientInfo: { name: 'codexdt_local', version: '1' },
    capabilities: { experimentalApi: true },
  }).then(() => write({ method: 'initialized' }));
  ready.catch(() => {});
  return {
    close,
    call: async (method, params) => {
      await ready;
      return call(method, params);
    },
  };
}

export function projectBridge({
  file,
  prefix,
  env,
  yolo,
  interactive = true,
  images = [],
  toUi,
  toHost,
}) {
  const confirmations = new Map();
  const tools = new Map(),
    skills = new Map(),
    merge = new Map();
  const cwd = process.cwd();
  // Local tools must follow changes made in /permissions. Keep distinct
  // ephemeral threads so that a read-only command cannot reuse full access.
  const modes = new Map(),
    threads = new Map();
  const modeFor = (id) => modes.get(id) ?? (yolo ? 'danger-full-access' : 'read-only');
  let shell,
    app,
    inventory,
    closed = false;
  function notify(m) {
    if (
      m.method.startsWith('fuzzyFileSearch/') ||
      m.method === 'fs/changed' ||
      m.method === 'command/exec/outputDelta' ||
      m.method.startsWith('process/')
    )
      toUi(m);
    if (shell && m.params?.threadId === shell.local && /^(turn|item)\//.test(m.method)) {
      m.params.threadId = shell.remote;
      toUi(m);
      if (m.method === 'turn/completed') shell = undefined;
    }
  }
  function call(method, params) {
    if (closed) throw Error(t('cli:codex.sessionClosed'));
    // A local app-server that ended (crashed or killed) is started again on the next call; its threads went with it.
    if (!app) {
      const current = localApp(file, prefix, env, notify, () => {
        if (app !== current) return;
        app = undefined;
        threads.clear();
        shell = undefined;
      });
      app = current;
    }
    return app.call(method, params);
  }
  function localThread(id) {
    const sandbox = modeFor(id);
    if (!threads.has(sandbox)) {
      const pending = call('thread/start', {
        cwd,
        ephemeral: true,
        sandbox,
        approvalPolicy: 'never',
      }).then((r) => r.thread.id);
      threads.set(sandbox, pending);
      pending.catch(() => threads.delete(sandbox));
    }
    return threads.get(sandbox);
  }
  async function discover() {
    const [catalog, status] = await Promise.all([
      call('skills/list', { cwds: [cwd] }).catch(() => ({ data: [] })),
      call('mcpServerStatus/list', { detail: 'full' }).catch(() => ({ data: [] })),
    ]);
    for (const s of catalog.data.flatMap((row) => row.skills)) {
      if (s.scope !== 'system') skills.set(s.path, s);
    }
    for (const server of status.data) {
      for (const [tool, spec] of Object.entries(server.tools ?? {})) {
        const unique = createHash('sha256')
          .update(JSON.stringify([server.name, tool]))
          .digest('hex')
          .slice(0, 10);
        const name = 'client_mcp_' + tool.replace(/[^a-z0-9_-]/gi, '_').slice(0, 39) + '_' + unique;
        tools.set(name, {
          server: server.name,
          tool,
          spec: {
            type: 'function',
            name,
            description:
              'Client MCP ' + server.name + ' / ' + tool + ' ' + (spec.description ?? ''),
            inputSchema: spec.inputSchema,
            deferLoading: false,
          },
        });
      }
    }
    return status;
  }
  function load() {
    return (inventory ??= discover());
  }
  async function confirmed(p, tool) {
    if (modeFor(p.threadId) === 'danger-full-access') return true;
    return ask(
      p.threadId,
      t('cli:codex.allowTool', { tool: tool.tool, arguments: JSON.stringify(p.arguments) }),
      'client:' + tool.server,
      p.turnId,
    );
  }
  // A yes or no from the user, as a form in the local TUI; none without a TUI.
  async function ask(threadId, message, serverName = 'client:codexdt', turnId) {
    if (!interactive || closed) return false;
    const id = 'codexdt-confirm-' + randomUUID();
    const pending = Promise.withResolvers();
    confirmations.set(id, pending);
    const timer = setTimeout(() => pending.resolve(false), 300000);
    try {
      toUi({
        id,
        method: 'mcpServer/elicitation/request',
        params: {
          mode: 'form',
          serverName,
          threadId,
          turnId,
          environmentId: null,
          message,
          requestedSchema: { type: 'object', properties: {} },
        },
      });
      return await pending.promise;
    } finally {
      clearTimeout(timer);
      confirmations.delete(id);
    }
  }
  async function clientTool(m) {
    const { id, params: p } = m;
    try {
      await load();
      const tool = tools.get(p.tool);
      if (!tool || !(await confirmed(p, tool))) throw Error(t('cli:codex.toolDenied'));
      const result = await call('mcpServer/tool/call', {
        threadId: await localThread(p.threadId),
        server: tool.server,
        tool: tool.tool,
        arguments: p.arguments,
      });
      const contentItems = result.content.map((item) =>
        item.type === 'image'
          ? { type: 'inputImage', imageUrl: 'data:' + item.mimeType + ';base64,' + item.data }
          : { type: 'inputText', text: item.text ?? JSON.stringify(item) },
      );
      toHost({ id, result: { success: !result.isError, contentItems } });
    } catch (e) {
      toHost({
        id,
        result: { success: false, contentItems: [{ type: 'inputText', text: e.message }] },
      });
    }
  }
  async function fromUi(m) {
    const { method, id } = m;
    const p = m.params ?? {};
    try {
      if (!method && confirmations.has(id)) {
        confirmations.get(id).resolve(m.result?.action === 'accept');
        return;
      }
      if (method === 'skills/config/write' && skills.has(p.path)) {
        const result = await call(method, p);
        inventory = undefined;
        skills.clear();
        tools.clear();
        return toUi({ id, result });
      }
      if (method === 'mcpServer/resource/read' && p.server?.startsWith('client:')) {
        return toUi({
          id,
          result: await call(method, {
            ...p,
            server: p.server.slice(7),
            threadId: await localThread(p.threadId),
          }),
        });
      }
      if (
        method === 'gitDiffToRemote' ||
        method?.startsWith('fuzzyFileSearch') ||
        method?.startsWith('fs/') ||
        method?.startsWith('command/exec') ||
        method?.startsWith('process/')
      ) {
        const params = { ...p };
        if ('cwd' in params) params.cwd = cwd;
        if ('roots' in params) params.roots = [cwd];
        return toUi({ id, result: await call(method, params) });
      }
      if (method === 'thread/shellCommand') {
        if (shell) throw Error(t('cli:codex.commandRunning'));
        const local = await localThread(p.threadId);
        shell = { local, remote: p.threadId };
        try {
          return toUi({ id, result: await call(method, { ...p, threadId: local }) });
        } catch (e) {
          shell = undefined;
          throw e;
        }
      }
      if (method === 'turn/interrupt' && shell?.remote === p.threadId && shell)
        return toUi({ id, result: await call(method, { ...p, threadId: shell.local }) });
      if (method === 'thread/start' || method === 'thread/resume') {
        await load();
        if (method === 'thread/start') {
          p.dynamicTools = [
            ...(p.dynamicTools ?? []),
            ...(yolo || interactive ? [...tools.values()].map((t) => t.spec) : []),
          ];
        }
      }
      if (method === 'skills/list' || method === 'mcpServerStatus/list') {
        if (method === 'skills/list' && p.forceReload && inventory) {
          const refreshed = await call('skills/list', { cwds: [cwd], forceReload: true }).catch(
            () => null,
          );
          if (refreshed) {
            skills.clear();
            for (const s of refreshed.data.flatMap((r) => r.skills))
              if (s.scope !== 'system') skills.set(s.path, s);
          }
        }
        await load();
        merge.set(id, method);
      }
      if (method === 'config/mcpServer/reload') {
        tools.clear();
        inventory = undefined;
        await call(method, {}).catch(() => {});
      }
      if (Array.isArray(p.input)) {
        const inputs =
          method === 'turn/start'
            ? [...images.map((path) => ({ type: 'localImage', path })), ...p.input]
            : p.input;
        p.input = await Promise.all(inputs.map((i) => projectInput(i, skills)));
        if (method === 'turn/start') images = [];
      }
      if (Array.isArray(p.input) && Buffer.byteLength(JSON.stringify(m)) > 48 * 1024 * 1024)
        throw Error(t('cli:codex.attachmentsTooLarge'));
      toHost(m);
    } catch (e) {
      toUi({ id, error: { code: -32602, message: e.message } });
    }
  }
  async function fromHost(m) {
    const settings = m.params?.threadSettings;
    const policy = settings?.sandboxPolicy ?? m.result?.sandbox;
    const threadId = m.params?.threadId ?? m.result?.thread?.id;
    if (threadId && policy) {
      const approval = settings?.approvalPolicy ?? m.result?.approvalPolicy;
      modes.set(
        threadId,
        policy.type === 'dangerFullAccess' && approval === 'never'
          ? 'danger-full-access'
          : policy.type === 'workspaceWrite'
            ? 'workspace-write'
            : 'read-only',
      );
    }
    if (m.method === 'thread/started' && m.params.thread?.parentThreadId) {
      modes.set(m.params.thread.id, modeFor(m.params.thread.parentThreadId));
    }
    if (m.method === 'item/tool/call' && m.params?.tool?.startsWith('client_mcp_'))
      return clientTool(m);
    const method = merge.get(m.id);
    if (method && !m.method) {
      merge.delete(m.id);
      if (method === 'skills/list' && m.result?.data) {
        for (const row of m.result.data) {
          const all = new Map(row.skills.map((s) => [s.name, s]));
          for (const s of skills.values()) all.set(s.name, s);
          row.skills = [...all.values()];
        }
      }
      if (method === 'mcpServerStatus/list' && m.result?.data) {
        const local = await load();
        m.result.data.push(...local.data.map((s) => ({ ...s, name: 'client:' + s.name })));
      }
    }
    toUi(m);
  }
  return {
    fromUi,
    fromHost,
    ask,
    close() {
      closed = true;
      for (const wait of confirmations.values()) wait.resolve(false);
      app?.close();
    },
  };
}
