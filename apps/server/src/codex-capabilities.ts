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
export const discovery = new Set([
  'skills/list',
  'skills/config/write',
  'hooks/list',
  'plugin/install',
  'plugin/uninstall',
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

export const preferences = [
  'model',
  'model_reasoning_effort',
  'model_reasoning_summary',
  'model_verbosity',
  'service_tier',
  'web_search',
  'personality',
  'approval_policy',
  'sandbox_mode',
  'approvals_reviewer',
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
  'features.hooks',
  'features.plugins',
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
export function historyPage(ids: string[], params: Params) {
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
      throw Error('无效的历史游标');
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

export function editableSettings(p: Params) {
  // These refer to the registered client environment. Never forward a custom
  // server worktree, config layer, or filesystem root in a permission change.
  const sandboxPolicy = p.sandboxPolicy;
  if (sandboxPolicy?.type === 'externalSandbox') throw Error('不支持外部沙箱');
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
