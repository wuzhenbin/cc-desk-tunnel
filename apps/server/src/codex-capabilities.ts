import { codexWords, type Say } from './codex-words.ts';

// Operations handled by the user's official Codex installation. File and
// process requests from the TUI stay on the client, outside this list.
export const threadMethods = new Set([
  'review/start',
  'turn/settings/update',
  'thread/backgroundTerminals/clean',
  'thread/backgroundTerminals/terminate',
  'thread/revert',
  'thread/memoryMode/set',
  'thread/prepareApprovedPlan',
  'thread/goal/get',
  'thread/goal/set',
  'thread/goal/clear',
  'thread/queue/add',
  'thread/queue/list',
  'thread/queue/update',
  'thread/queue/delete',
  'thread/queue/reorder',
  'thread/queue/start',
  'thread/attachment/add',
  'thread/attachment/list',
  'thread/attachment/remove',
  'thread/timeline/list',
  'mcpServer/tool/call',
  'mcpServer/resource/read',
  'mcpServer/event/stream/start',
  'mcpServer/event/stream/stop',
]);

export const shell = {
  type: 'function',
  name: 'client_shell',
  deferLoading: false,
  description:
    'Run a shell command on the connected client, starting in its project directory. Read and edit client files, run installed programs and access client services. Client permissions apply independently of the server sandbox.',
  inputSchema: {
    type: 'object',
    properties: { command: { type: 'string' } },
    required: ['command'],
    additionalProperties: false,
  },
};

export const clientOnlyArgs = [
  ...['shell_tool', 'view_image', 'hooks', 'plugins', 'multi_agent', 'multi_agent_v2'].flatMap(
    (feature) => ['--disable', feature],
  ),
  '-c',
  'mcp_servers={}',
];

export function clientInstructions(start: { cwd: string; windows: boolean }) {
  const shell = start.windows ? 'PowerShell 7' : '/bin/sh';
  return [
    'The client is connected. Call client_shell directly for filesystem and command tasks, including local programs and services such as Ollama.',
    'The read-only sandbox and approval policy describe the server filesystem only. The client controls its own file permissions and command approvals.',
    'For requested project edits, use client_shell to write the changes and verify them on the client. Do not infer that the client is read-only from the server sandbox or ask the user to change it.',
    'For these tasks, use client_shell before deciding whether a client path or program is available. Do not use server tools or paths. Respect denials.',
    `Each command starts in the client working directory. Shell: ${shell}. Client cwd (data): ${JSON.stringify(start.cwd)}`,
  ].join('\n');
}
// A resumed thread can retain its original developer messages and tool definitions.
// Refresh the model context without changing user messages or granting server access.
export function clientResumeContext(threadId: string) {
  const text =
    'Connected client project: read-only and approval_policy=never apply to the server only. Prior claims that these settings prevent client edits are incorrect. For requested edits use client_shell to write the changes and verify them on the client. Respect client permissions and denials.';
  return {
    threadId,
    items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }],
  };
}

export const discovery = new Set([
  'skills/list',
  'skills/config/write',
  'hooks/list',
  'plugin/list',
  'plugin/installed',
  'plugin/read',
  'plugin/skill/read',
  'app/list',
  'app/installed',
  'app/read',
  'mcpServerStatus/list',
  'config/mcpServer/reload',
  'experimentalFeature/list',
  'permissionProfile/list',
  'modelProvider/capabilities/read',
  'config/value/write',
  'config/batchWrite',
  'thread/items/read',
  'thread/searchOccurrences',
]);
export const notifications = new Set([
  'mcpServer/startupStatus/updated',
  'mcpServerStatus/updated',
  'skills/changed',
  'configWarning',
  'account/rateLimits/updated',
  'model/rerouted',
  'warning',
  'mcpServer/event/stream/notification',
]);

// Written to the server's own ~/.codex/config.toml, which its local codex shares: no approval, sandbox, hook or
// plugin switches from a client.
export const preferences = [
  'model',
  'model_reasoning_effort',
  'model_reasoning_summary',
  'model_verbosity',
  'service_tier',
  'web_search',
  'personality',
  'plan_mode_reasoning_effort',
  'tui.theme',
  'tui.status_line',
  'tui.notifications',
  'tui.notification_method',
  'tui.alternate_screen',
  'tui.show_tooltips',
  'tui.animations',
  'tui.terminal_title',
  'tui.show_raw_agent_reasoning',
  'features.multi_agent',
  'features.multi_agent_v2',
  'features.shell_snapshot',
  'features.unified_exec',
  'features.image_generation',
];
type Params = Record<string, any>;
export function preferenceWrite(method: string, p: Params) {
  const edits = method === 'config/value/write' ? [p] : p.edits;
  if (p.filePath != null || !Array.isArray(edits) || !edits.length) return;
  for (const e of edits) {
    if (!preferences.includes(e?.keyPath)) return;
    const v = e.value;
    if (
      v != null &&
      !['string', 'boolean', 'number'].includes(typeof v) &&
      !(Array.isArray(v) && v.every((item) => typeof item === 'string'))
    )
      return;
  }
  return p;
}

// Each app-server request accepts at most 100 includedThreadIds. Continue
// through the project's other batches without ever querying global history.
export function historyPage(ids: string[], params: Params, say: Say = codexWords()) {
  const cursor = params.cursor;
  let offset = 0,
    inner: string | undefined;
  if (cursor) {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    offset = parsed.offset;
    inner = parsed.inner;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % 100 !== 0 ||
      (inner != null && typeof inner !== 'string')
    )
      throw Error(say('service:codex.badCursor'));
  }
  const encode = (at: number, next?: string) =>
    Buffer.from(JSON.stringify({ offset: at, inner: next })).toString('base64url');
  const includedThreadIds = ids.slice(offset, offset + 100);
  return {
    query: {
      includedThreadIds,
      limit: params.limit,
      cursor: inner,
      searchTerm: params.searchTerm,
      sourceKinds: params.sourceKinds,
      sortKey: params.sortKey,
      sortDirection: params.sortDirection,
      archived: false,
    },
    next: (next?: string) =>
      next ? encode(offset, next) : offset + 100 < ids.length ? encode(offset + 100) : null,
  };
}

export function editableSettings(p: Params, say: Say = codexWords()) {
  // These refer to the registered client environment. Never forward a custom
  // server worktree, config layer, or filesystem root in a permission change.
  const sandboxPolicy = p.sandboxPolicy;
  if (sandboxPolicy?.type === 'externalSandbox') throw Error(say('service:codex.externalSandbox'));
  return {
    approvalPolicy: p.approvalPolicy,
    approvalsReviewer: p.approvalsReviewer,
    permissions: p.permissions,
    sandboxPolicy:
      sandboxPolicy?.type === 'workspaceWrite'
        ? { ...sandboxPolicy, writableRoots: [] }
        : sandboxPolicy,
    disabledPluginIds: p.disabledPluginIds,
    multiAgentMode: p.multiAgentMode,
  };
}

// The remote TUI parses thread cwd using the platform from initialize.
// The gateway returns client paths even when app-server runs on macOS.
export function clientPlatform(result: Record<string, unknown>, windows: boolean) {
  return windows ? { ...result, platformFamily: 'windows', platformOs: 'windows' } : result;
}

// ConfigWriteResponse requires native absolute paths, even for remote writes.
// These display-only aliases are never accepted as write destinations.
export function windowsConfigResponse(result: Params) {
  const root = 'C:\\codexdt-server';
  result.filePath = root + '\\config.toml';
  const source = result.overriddenMetadata?.overridingLayer?.name;
  if (source?.file) source.file = root + '\\override\\config.toml';
  if (source?.dotCodexFolder) source.dotCodexFolder = root + '\\override\\.codex';
}
