import { isAbsolute, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { t } from './i18n.mjs';

// Without YOLO, what the server's app-server asks the client's exec-server to do is checked here, on the client.
// The exec-server enforces only the sandbox it is sent, and the server decides that: an approved command comes with
// `sandbox: null`, and on Windows a "read-only" sandbox is not enforced at all (windowsSandboxLevel: disabled). So
// a command runs without a sandbox only when the user approved that call in the local TUI (its itemId is the
// request's toolCallId), chose full access there, or allows it now; a write needs a file change the user approved,
// or workspace-write chosen in the TUI, and stays inside the project or the temporary directory.
const READS = /^fs\/(get|read|list|stat|exists|search|watch)/i;

const pathOf = (value) => {
  if (typeof value !== 'string') return;
  try {
    return value.startsWith('file:') ? fileURLToPath(value) : value;
  } catch {
    return undefined;
  }
};

export function executorGuard({
  yolo,
  cwd = process.cwd(),
  windows = process.platform === 'win32',
  ask,
}) {
  const pending = new Map();
  const approvedCalls = new Set();
  const sessionCommands = new Set();
  const fileGrants = new Set();
  let fileSession = false;
  // What the user chose in the local TUI (never what the server says the thread has).
  let chosen;
  // The thread a form is shown for when a request names none.
  let thread;
  const roots = [cwd, tmpdir()].map((root) => resolve(root));
  const inside = (path) => {
    const file = pathOf(path);
    if (!file || !isAbsolute(file)) return false;
    return roots.some((root) => {
      const rel = relative(
        windows ? root.toLowerCase() : root,
        windows ? file.toLowerCase() : file,
      );
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
  };
  const writable = () => chosen === 'workspaceWrite' || fileSession || fileGrants.size > 0;
  // A sandbox the exec-server enforces, reading anywhere and writing only where a write is allowed.
  function confined(sandbox) {
    const permissions = sandbox?.permissions;
    if (permissions?.type !== 'managed' || permissions.network !== 'restricted') return false;
    if (windows && (sandbox.windowsSandboxLevel ?? 'disabled') === 'disabled') return false;
    const fs = permissions.file_system;
    if (fs?.type !== 'restricted' || !Array.isArray(fs.entries)) return false;
    return fs.entries.every(
      (entry) =>
        entry?.access === 'read' ||
        (entry?.access === 'write' &&
          writable() &&
          entry.path?.type === 'path' &&
          inside(entry.path.path)),
    );
  }
  function decide(m) {
    const { method } = m;
    const p = m.params ?? {};
    if (!method || chosen === 'dangerFullAccess') return;
    if (method === 'process/start') {
      if (approvedCalls.has(p.metadata?.toolCallId)) return;
      const argv = Array.isArray(p.argv) ? p.argv.map(String) : [];
      const command = argv.at(-1);
      if (command && [...sessionCommands].some((approved) => approved.includes(command))) return;
      if (p.sandbox && confined(p.sandbox)) return;
      return {
        threadId: p.metadata?.threadId ?? thread,
        message: t('cli:codex.allowUnsandboxed', { command: argv.join(' ') }),
      };
    }
    if (method.startsWith('fs/') && !READS.test(method)) {
      const paths = [p.path, p.source, p.destination, p.target, ...(p.paths ?? [])].filter(
        (path) => path !== undefined,
      );
      if (writable() && paths.length && paths.every(inside)) return;
      return {
        threadId: thread,
        message: t('cli:codex.allowWrite', { method, path: paths.map(pathOf).join(', ') }),
      };
    }
  }
  return {
    // Approval requests the server sends to the local TUI.
    fromHost(m) {
      if (typeof m?.params?.threadId === 'string') thread = m.params.threadId;
      if (m?.id != null && m.method === 'item/commandExecution/requestApproval')
        pending.set(m.id, { kind: 'command', item: m.params?.itemId, command: m.params?.command });
      if (m?.id != null && m.method === 'item/fileChange/requestApproval')
        pending.set(m.id, { kind: 'file', item: m.params?.itemId });
      if (m?.method === 'item/completed' && m.params?.item?.id) fileGrants.delete(m.params.item.id);
    },
    // The user's answers and choices in the local TUI.
    fromUi(m) {
      if (!m) return;
      if (!m.method && pending.has(m.id)) {
        const asked = pending.get(m.id);
        pending.delete(m.id);
        const decision = m.result?.decision;
        const name = typeof decision === 'string' ? decision : Object.keys(decision ?? {})[0];
        if (!name?.startsWith('accept')) return;
        const forSession = name === 'acceptForSession';
        if (asked.kind === 'command') {
          if (asked.item) approvedCalls.add(asked.item);
          if (forSession && typeof asked.command === 'string') sessionCommands.add(asked.command);
        } else {
          if (asked.item) fileGrants.add(asked.item);
          fileSession ||= forSession;
        }
        return;
      }
      const p = m.params ?? {};
      const policy = p.sandboxPolicy?.type;
      if (policy && /settings\/update$|^turn\/start$/.test(m.method ?? '')) chosen = policy;
    },
    // Undefined to pass a request on, else why it is refused.
    async check(raw) {
      if (yolo) return;
      let messages;
      try {
        messages = JSON.parse(raw.toString());
      } catch {
        return;
      }
      for (const m of Array.isArray(messages) ? messages : [messages]) {
        const question = m && typeof m === 'object' ? decide(m) : undefined;
        if (question && !(await ask(question.threadId, question.message)))
          return { ids: (Array.isArray(messages) ? messages : [messages]).map((x) => x?.id) };
      }
    },
  };
}
