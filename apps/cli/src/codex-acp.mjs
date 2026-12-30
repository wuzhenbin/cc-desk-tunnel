import { MAX_FRAME_BYTES } from '@cc-desk-tunnel/protocol';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { execute } from './codex-shell.mjs';
import { currentLanguage, t } from './i18n.mjs';

// `codexdt acp`: Codex on the service as an agent of the Agent Client Protocol (agentclientprotocol.com), over standard
// input and output, as `ccdt acp` is for Claude. It speaks codexdt's line mode to the service: Codex runs there, and
// the commands it runs on this computer come here as ACP tool calls, asked about first unless the session skips
// approval. Each ACP session has a connection of its own, since one connection carries one Codex session.

export const ACP_VERSION = 1;
const MODES = ['default', 'bypassPermissions'];
const modes = (yolo) => ({
  currentModeId: yolo ? 'bypassPermissions' : 'default',
  availableModes: MODES.map((id) => ({
    id,
    name: t(`cli:codex.acp.mode.${id}.name`),
    description: t(`cli:codex.acp.mode.${id}.detail`),
  })),
});
const DENIED = 'User denied this command. Do not retry.';
const invalid = (message) => Object.assign(new Error(message), { code: -32602 });
const noSession = (id) => invalid(t('cli:codex.acp.noSession', { id: String(id) }));
const text = (words) => ({ type: 'text', text: words });
const title = (command) => {
  const first = command.trim().split(/\r?\n/)[0] ?? '';
  return first.length > 120 || command.trim().includes('\n') ? first.slice(0, 117) + '…' : first;
};

// An ACP prompt as the one text Codex takes: what the client attached is quoted after its URI, a link is named by it.
export function codexPrompt(blocks = []) {
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'text') parts.push(block.text);
    else if (block?.type === 'resource_link') parts.push(`@${block.uri}`);
    else if (block?.type === 'resource' && typeof block.resource?.text === 'string')
      parts.push(`<context ref="${block.resource.uri}">\n${block.resource.text}\n</context>`);
    else throw invalid(t('cli:codex.acp.unsupportedContent', { type: String(block?.type) }));
  }
  const words = parts.join('\n').trim();
  if (!words) throw invalid(t('cli:codex.noTask'));
  return words;
}

// `context.connect()` makes a connection to the service, `context.yolo` is how sessions start (codexdt runs commands
// without asking unless --no-yolo), `context.run` runs a command on this computer.
export async function serveCodexAcp(
  context,
  { input = process.stdin, output = process.stdout } = {},
) {
  const run = context.run ?? execute;
  const sessions = new Map();
  const asked = new Map();
  const open = new Set();
  let nextId = 1;
  let over = false;
  const write = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const notify = (entry, update) => {
    if (!entry.closed) write({ method: 'session/update', params: { sessionId: entry.id, update } });
  };
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      const id = `codexdt-${nextId++}`;
      asked.set(id, { resolve, reject });
      write({ id, method, params });
    });
  const shut = (link) => {
    open.delete(link);
    return Promise.resolve(link.close()).catch(() => {});
  };

  // A Codex session opened over a connection of its own: resolves with the tunnel's ID for it once Codex is ready.
  async function opened(entry, resume) {
    const link = await context.connect();
    if (over) {
      await shut(link);
      throw Error(t('cli:acp.inputEnded'));
    }
    open.add(link);
    if (!link.codex) {
      await shut(link);
      throw Error(t('cli:codex.notEnabled'));
    }
    if (link.ended) {
      await shut(link);
      throw Error(t('cli:codex.offline'));
    }
    return await new Promise((resolve, reject) => {
      let ready = false;
      const lost = () => {
        open.delete(link);
        if (!ready) return reject(Error(t('cli:codex.offline')));
        // A connection let go of here is no news to the turn.
        if (entry.link !== link) return;
        entry.link = undefined;
        entry.turn?.fail(Error(t('cli:codex.tunnelLost')));
      };
      link.once('end', lost);
      link.on('message', (m) => {
        if (m?.type !== 'codex' || (ready && entry.link !== link)) return;
        if (!ready) {
          if (m.action === 'ready') {
            ready = true;
            entry.link = link;
            resolve(m.id);
          } else if (m.action === 'error') {
            link.off('end', lost);
            void shut(link);
            reject(Error(m.message));
          }
          return;
        }
        heard(entry, link, m);
      });
      link.send({
        type: 'codex',
        action: 'open',
        cwd: entry.cwd,
        language: currentLanguage(),
        windows: process.platform === 'win32',
        ...(resume ? { resume } : {}),
      });
    });
  }

  // What the service says of a session's turn.
  function heard(entry, link, m) {
    const turn = entry.turn;
    if (m.action === 'error') {
      // The service stops the session with an error: the next prompt opens it again.
      entry.link = undefined;
      turn?.fail(Error(m.message));
      return void shut(link);
    }
    if (!turn) return;
    if (m.action === 'progress' && m.text) {
      notify(entry, { sessionUpdate: 'agent_message_chunk', content: text(m.text + '\n\n') });
    } else if (m.action === 'command' && typeof m.command === 'string') {
      turn.commands = turn.commands.then(() => command(entry, link, turn, m));
    } else if (m.action === 'done') {
      void turn.commands.then(() => {
        if (m.text) notify(entry, { sessionUpdate: 'agent_message_chunk', content: text(m.text) });
        turn.end('end_turn');
      });
    }
  }

  async function command(entry, link, turn, m) {
    if (turn.over) return;
    const toolCallId = `codex-command-${m.id}`;
    const call = { toolCallId, title: title(m.command), kind: 'execute' };
    notify(entry, {
      sessionUpdate: 'tool_call',
      ...call,
      status: 'pending',
      rawInput: { command: m.command },
      content: [{ type: 'content', content: text(m.command) }],
    });
    let allowed = entry.yolo;
    if (!allowed) {
      const options = [
        { optionId: 'allow', name: t('cli:codex.acp.allow'), kind: 'allow_once' },
        { optionId: 'always', name: t('cli:codex.acp.always'), kind: 'allow_always' },
        { optionId: 'reject', name: t('cli:codex.acp.reject'), kind: 'reject_once' },
      ];
      let outcome;
      try {
        ({ outcome } = await ask('session/request_permission', {
          sessionId: entry.id,
          toolCall: { ...call, status: 'pending', rawInput: { command: m.command } },
          options,
        }));
      } catch {}
      if (turn.over) return;
      const chosen =
        outcome?.outcome === 'selected' &&
        options.find((option) => option.optionId === outcome.optionId);
      allowed = !!chosen && chosen.kind !== 'reject_once';
      if (chosen?.kind === 'allow_always') {
        entry.yolo = true;
        notify(entry, { sessionUpdate: 'current_mode_update', currentModeId: 'bypassPermissions' });
      }
    }
    let result;
    if (allowed) {
      notify(entry, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' });
      try {
        result = await run(m.command, turn.signal);
      } catch (error) {
        if (turn.over) return;
        result = { success: false, text: error.message };
      }
    } else result = { success: false, text: DENIED };
    if (turn.over) return;
    notify(entry, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: result.success ? 'completed' : 'failed',
      content: [{ type: 'content', content: text(result.text) }],
      rawOutput: result,
    });
    if (entry.link === link)
      link.send({
        type: 'codex',
        action: 'result',
        id: m.id,
        success: result.success,
        text: result.text,
      });
  }

  // The session's connection, opened again where it was lost or cancelled: Codex continues the same session.
  async function linked(entry) {
    if (entry.link) return entry.link;
    return await (entry.linking ??= (async () => {
      try {
        entry.tunnel = await opened(entry, entry.tunnel);
      } catch (error) {
        // A session no turn of which began is not saved by the service: another takes its place.
        if (entry.begun) throw error;
        entry.tunnel = await opened(entry);
      }
      return entry.link;
    })().finally(() => (entry.linking = undefined)));
  }

  function leave(entry) {
    entry.closed = true;
    sessions.delete(entry.id);
    entry.turn?.end('cancelled');
    const link = entry.link;
    entry.link = undefined;
    if (link) return shut(link);
  }

  async function started(params, resume) {
    const { cwd } = params;
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw invalid(t('cli:acp.badCwd'));
    const entry = { cwd, yolo: !!context.yolo, begun: !!resume };
    const tunnel = await opened(entry, resume);
    entry.tunnel = tunnel;
    entry.id = resume ?? tunnel;
    const previous = sessions.get(entry.id);
    if (previous) await leave(previous);
    sessions.set(entry.id, entry);
    return entry;
  }

  const methods = {
    initialize: () => ({
      protocolVersion: ACP_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { close: {}, resume: {} },
      },
      authMethods: [],
      agentInfo: { name: 'codexdt', title: 'CC Desk Tunnel Codex', version: context.version },
    }),
    async 'session/new'(params) {
      const entry = await started(params);
      return { sessionId: entry.id, modes: modes(entry.yolo) };
    },
    // The line mode keeps no history to replay: the session goes on from where it was.
    async 'session/load'(params) {
      if (!params.sessionId) throw noSession(params.sessionId);
      const entry = await started(params, String(params.sessionId));
      return { modes: modes(entry.yolo) };
    },
    async 'session/resume'(params) {
      return await methods['session/load'](params);
    },
    async 'session/set_mode'({ sessionId, modeId }) {
      const entry = sessions.get(sessionId);
      if (!entry) throw noSession(sessionId);
      if (!MODES.includes(modeId))
        throw invalid(t('cli:codex.acp.badMode', { mode: String(modeId) }));
      entry.yolo = modeId === 'bypassPermissions';
      return {};
    },
    async 'session/close'({ sessionId }) {
      const entry = sessions.get(sessionId);
      if (!entry) throw noSession(sessionId);
      await leave(entry);
      return {};
    },
    async 'session/prompt'({ sessionId, prompt }) {
      const entry = sessions.get(sessionId);
      if (!entry) throw noSession(sessionId);
      if (entry.turn) throw invalid(t('cli:codex.acp.busy'));
      const words = codexPrompt(prompt);
      const frame = { type: 'codex', action: 'prompt', text: words };
      if (words.length > 200000 || Buffer.byteLength(JSON.stringify(frame)) > MAX_FRAME_BYTES)
        throw invalid(t('cli:codex.frameTooLarge'));
      const controller = new AbortController();
      let settle;
      const finished = new Promise((resolve, reject) => (settle = { resolve, reject }));
      const turn = {
        over: false,
        signal: controller.signal,
        commands: Promise.resolve(),
        end(reason) {
          if (turn.over) return;
          turn.over = true;
          controller.abort();
          if (entry.turn === turn) entry.turn = undefined;
          settle.resolve({ stopReason: reason });
        },
        fail(error) {
          if (turn.over) return;
          turn.over = true;
          controller.abort();
          if (entry.turn === turn) entry.turn = undefined;
          settle.reject(error);
        },
      };
      entry.turn = turn;
      try {
        const link = await linked(entry);
        if (turn.over) return await finished;
        entry.begun = true;
        link.send(frame);
      } catch (error) {
        turn.fail(error);
      }
      return await finished;
    },
  };

  // Codex cannot be interrupted over the line mode: the session's connection is let go of, which stops it on the
  // service, and the next prompt continues the session.
  function cancel(sessionId) {
    const entry = sessions.get(sessionId);
    if (!entry?.turn) return;
    entry.turn.end('cancelled');
    const link = entry.link;
    entry.link = undefined;
    if (link) void shut(link);
  }

  async function handle(message) {
    if (message.method === undefined) {
      const waiting = asked.get(message.id);
      if (!waiting) return;
      asked.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result ?? {});
      return;
    }
    if (message.method === 'session/cancel') return cancel(message.params?.sessionId);
    if (message.id === undefined) return;
    const method = Object.hasOwn(methods, message.method) ? methods[message.method] : undefined;
    if (!method)
      return write({
        id: message.id,
        error: { code: -32601, message: t('cli:acp.unsupported', { method: message.method }) },
      });
    try {
      write({ id: message.id, result: (await method(message.params ?? {})) ?? null });
    } catch (error) {
      write({
        id: message.id,
        error: {
          code: typeof error.code === 'number' ? error.code : -32603,
          message: error.message,
        },
      });
    }
  }

  output.on('error', () => {});
  for await (const raw of createInterface({ input })) {
    if (!raw.trim()) continue;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      write({ id: null, error: { code: -32700, message: t('cli:acp.notJson') } });
      continue;
    }
    void handle(message);
  }
  over = true;
  for (const waiting of asked.values()) waiting.reject(new Error(t('cli:acp.inputEnded')));
  await Promise.all([...[...sessions.values()].map(leave), ...[...open].map(shut)]);
  return 0;
}
