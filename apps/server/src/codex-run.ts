import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { McpHttpServerConfig, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { phrase } from '@cc-desk-tunnel/i18n';
import { eventPayloadSchema } from '@cc-desk-tunnel/protocol';
import type { CodexAccount, Effort, EventPayload, PermissionMode } from '@cc-desk-tunnel/protocol';
import { countdownOff } from './approval-countdown.ts';
import type { ClaudeRun } from './claude.ts';
import { nativeDirectory, sshPath } from './claude.ts';
import { elicitationQuestions, toolCallApproval } from './codex-elicitation.ts';
import { CodexStream, innerCommand } from './codex-stream.ts';
import type { CodexRequest } from './codex-stream.ts';
import { RpcError, startAppServer } from './codex-rpc.ts';
import type { AppServer } from './codex-rpc.ts';
import { confined, located } from './confinement.ts';
import type { Confinement } from './confinement.ts';
import type { Execution } from './device-terms.ts';
import { said } from './errors.ts';
import { deviceRemoval } from './removal-check.ts';
import { removalReason } from './removal-hook.ts';
import { sessionPrompt } from './session-prompt.ts';
import type { SessionMcpPrompt } from './session-prompt.ts';

// Codex as the second agent of the service's sessions (docs/feature/codex-adapter in the companion docs). A run
// starts the unmodified Codex CLI's `app-server` in the session's working directory on this server, takes up the
// session's Codex thread or starts one, and goes on turn by turn as a Claude Code run does: what is sent meanwhile
// steers the turn under way, a stop interrupts it, and the run ends with the last turn once nothing more is waiting.
// Codex works on the user's computers as Claude does, with the session's `ssh` (see `codexInstructions`), and asks
// before what it does; the service answers by the session's mode, and has the user answer the rest.

export type CodexOptions = {
  executable: string;
  // The CLI and what it runs are confined as Claude Code is, where the kernel allows it (confinement.ts).
  confinement?: Confinement;
  environment?: Record<string, string>;
  help?: string;
};
export type CodexRun = Pick<
  ClaudeRun,
  | 'sessionId'
  | 'nativeRoot'
  | 'projectPath'
  | 'execution'
  | 'permissionMode'
  | 'model'
  | 'effort'
  | 'input'
  | 'dataDir'
  | 'signal'
  | 'emit'
  | 'approve'
  | 'ssh'
  | 'mcpServers'
  | 'mcpPrompt'
  | 'memory'
  | 'controls'
  | 'turnEnded'
> & {
  // The session's Codex thread, to take up; none for a session's first run.
  thread?: string;
  // Told the thread as soon as Codex started it, for the session to keep.
  bindThread: (thread: string) => void;
  // Each model request's tokens, for the call log.
  usage?: (request: CodexRequest) => void;
};

// How the session's mode answers Codex's approvals. Codex asks about every command it does not know to be harmless
// (`untrusted`) and every file change; the service lets through what the mode allows without asking, and has the user
// answer the rest. The removal check of the user's computers asks in every mode, as it does for Claude Code. Modes
// without a counterpart in Codex (auto, plan) ask about everything, as `default` does.
export type CodexMode = 'default' | 'acceptEdits' | 'bypassPermissions';
export const codexMode = (mode: PermissionMode): CodexMode =>
  mode === 'acceptEdits' || mode === 'bypassPermissions' ? mode : 'default';
export const CODEX_POLICY = {
  approvalPolicy: 'untrusted',
  approvalsReviewer: 'user',
  // Claude Code's own tools are not sandboxed either: the service's confinement is the boundary of both, and a
  // sandbox of Codex's would keep it from the session's `ssh`, which reaches the user's computers over the network.
  sandbox: 'danger-full-access',
} as const;
// What every Codex thread of a session is configured with. Commands run in a shell that is not a login shell: a login
// shell reads the system's profile, which on macOS puts the system's directories first on the PATH, and so the
// system's ssh before the session's, which alone knows the user's computers (`ssh device-*`).
export const CODEX_CONFIG = { allow_login_shell: false } as const;

// What Codex reads after its own instructions: the session prompt every Claude Code session has, and how its words
// for Claude Code's tools read for Codex.
export function codexInstructions(
  projectPath: string,
  sessionId: string,
  execution?: Execution,
  help?: string,
  mcp?: SessionMcpPrompt,
  memoryShared?: boolean,
) {
  return [
    sessionPrompt(projectPath, sessionId, execution, help, mcp, memoryShared),
    '',
    '## Codex in CC Desk Tunnel',
    'You are Codex, the agent of this session; what is said above of Claude and of Claude Code applies to you. Read "your native Bash tool" as your shell tool, which runs commands on this server, and "Read/Edit" as reading and patching files with your own tools, which also act on this server only.',
    ...(execution
      ? [
          "apply_patch changes files on this server, not on the device: change the project's files on the device over ssh, for example with a quoted here-document that writes the file or applies a unified diff with git apply or patch there. Show what you change in your reply when it helps the user follow it.",
          "The working directory your environment names is this server's scratch directory for the session, not a directory of the device: never cd to it on the device, and never write project files into it. Commands on the device work in the project directory named above.",
        ]
      : [
          'This session has no computer of its own: apply_patch and your shell work on the project here.',
        ]),
    "The session keeps no task tool of Claude Code's: keep a plan of a longer piece of work with your own plan tool, which the user sees as a checklist.",
    'To look at a picture copied to this server as said above, open it with your view_image tool where it says the Read tool.',
  ].join('\n');
}

// The session's MCP servers as Codex's configuration takes them: each by its URL, for the thread alone.
export function codexMcpConfig(servers?: Record<string, McpHttpServerConfig>) {
  if (!servers || !Object.keys(servers).length) return undefined;
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [
      name,
      { url: server.url, ...(server.headers ? { http_headers: server.headers } : {}) },
    ]),
  );
}

// The app-server the service starts, confined as Claude Code is where it can be.
export function codexCommand(options: CodexOptions) {
  return options.confinement
    ? confined(options.confinement, [located(options.executable), 'app-server'])
    : [options.executable, 'app-server'];
}

// The environment Codex runs in: the service's, and the session's `ssh` first on the PATH. Codex keeps its sign-in and
// threads in its own home (CODEX_HOME, or ~/.codex) of the service's user, as `codex login` there put them.
export function codexEnvironment(options: CodexOptions, ssh?: CodexRun['ssh']): NodeJS.ProcessEnv {
  return { ...process.env, ...options.environment, ...sshPath(ssh) };
}

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
type CodexModel = {
  id: string;
  model: string;
  displayName?: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
};
// What Codex offers, as the clients take a session's models and account: its models, the default first, with the
// efforts each takes that the service's sessions have; the account it is signed in to.
export function codexCapabilities(
  models: CodexModel[],
  account: Record<string, any> | null | undefined,
): Extract<EventPayload, { type: 'native.capabilities' }> {
  const shown = models.filter((model) => !model.hidden);
  const efforts = (model: CodexModel) =>
    (model.supportedReasoningEfforts ?? [])
      .map((option) => option.reasoningEffort)
      .filter((effort): effort is Effort => EFFORTS.has(effort));
  const info = (model: CodexModel) => ({
    value: model.model,
    displayName: model.displayName || model.model,
    description: model.description ?? '',
    source: 'native' as const,
    supportedEffortLevels: efforts(model),
  });
  const preferred = shown.find((model) => model.isDefault) ?? shown[0];
  return {
    type: 'native.capabilities',
    models: [
      ...(preferred
        ? [
            {
              ...info(preferred),
              value: 'default',
              displayName: `Default (${preferred.displayName || preferred.model})`,
              resolvedModel: preferred.model,
            },
          ]
        : []),
      ...shown.map(info),
    ],
    account: {
      ...(typeof account?.email === 'string' ? { email: account.email } : {}),
      ...(typeof account?.planType === 'string' ? { subscriptionType: account.planType } : {}),
      apiProvider: account?.type === 'apiKey' ? 'openai-api-key' : 'openai',
    },
    commands: [],
    commandDetails: [],
  };
}

async function readCapabilities(app: AppServer) {
  const [models, account] = await Promise.all([
    app.request<{ data?: CodexModel[] }>('model/list', {}),
    app.request<{ account?: Record<string, any> | null; requiresOpenaiAuth?: boolean }>(
      'account/read',
      { refreshToken: false },
    ),
  ]);
  return {
    capabilities: codexCapabilities(models.data ?? [], account.account),
    signedOut: !account.account && account.requiresOpenaiAuth === true,
  };
}

const nothing = { notification: () => {}, request: async () => ({}), closed: () => {} };
// Starts Codex without a thread to read what it offers, for a session that has not run yet or the account page.
export async function readCodexStatus(options: CodexOptions, cwd: string) {
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const { app } = await startAppServer(
    codexCommand(options),
    { cwd, env: codexEnvironment(options) },
    nothing,
  );
  try {
    return await readCapabilities(app);
  } finally {
    await app.close();
  }
}

// The names Codex gives threads, for sessions made of them (see `codex.import`); a thread it no longer has is left out.
export async function readCodexThreads(options: CodexOptions, cwd: string, threads: string[]) {
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const { app } = await startAppServer(
    codexCommand(options),
    { cwd, env: codexEnvironment(options) },
    nothing,
  );
  try {
    const found = new Map<string, { title?: string }>();
    for (const thread of threads) {
      const read = await app
        .request<{ thread?: { name?: string | null; preview?: string | null } }>('thread/read', {
          threadId: thread,
          includeTurns: false,
        })
        .catch(() => undefined);
      if (!read?.thread) continue;
      const title = (read.thread.name || read.thread.preview || '').trim().split('\n')[0];
      found.set(thread, title ? { title: title.slice(0, 120) } : {});
    }
    return found;
  } finally {
    await app.close();
  }
}

// The account Codex is signed in to and how its limits stand, for the account page; and the version that tells them.
export async function readCodexAccount(options: CodexOptions, cwd: string): Promise<CodexAccount> {
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const { app, initialized } = await startAppServer(
    codexCommand(options),
    { cwd, env: codexEnvironment(options) },
    nothing,
  );
  try {
    const read = await app.request<{
      account?: Record<string, any> | null;
      requiresOpenaiAuth?: boolean;
    }>('account/read', { refreshToken: false });
    const account = read.account ?? undefined;
    const version = /\d+\.\d+\.\d+/.exec(initialized.userAgent ?? '')?.[0];
    const result: CodexAccount = {
      signedIn: !!account || read.requiresOpenaiAuth === false,
      ...(account?.type && { kind: String(account.type).slice(0, 40) }),
      ...(account?.email && { email: String(account.email).slice(0, 320) }),
      ...(account?.planType && { plan: String(account.planType).slice(0, 80) }),
      ...(version && { version }),
    };
    if (!account) return result;
    // Only a ChatGPT plan has limits; an API key's are the API's.
    const limits = await app
      .request<{ rateLimits?: Record<string, any> }>('account/rateLimits/read', {})
      .catch(() => undefined);
    const snapshot = limits?.rateLimits;
    if (!snapshot) return result;
    const window = (value: Record<string, any> | null | undefined) =>
      value && typeof value.usedPercent === 'number'
        ? {
            usedPercent: value.usedPercent,
            ...(Number.isInteger(value.windowDurationMins) &&
              value.windowDurationMins >= 0 && { windowMinutes: value.windowDurationMins }),
            ...(Number.isInteger(value.resetsAt) && { resetsAt: value.resetsAt }),
          }
        : undefined;
    const primary = window(snapshot.primary);
    const secondary = window(snapshot.secondary);
    return {
      ...result,
      limits: {
        ...(primary && { primary }),
        ...(secondary && { secondary }),
        ...(snapshot.rateLimitReachedType && {
          reached: String(snapshot.rateLimitReachedType).slice(0, 80),
        }),
      },
    };
  } finally {
    await app.close();
  }
}

// A copy of the session's thread, whole, or up to just before the turn the message `before` (the platform's ID of a
// user message) started. Undefined when the thread has no turn of that message, as one made before turns were told
// the platform's IDs: such a fork starts a thread of its own.
export async function forkCodexThread(
  options: CodexOptions,
  cwd: string,
  thread: string,
  before?: string,
) {
  const { app } = await startAppServer(
    codexCommand(options),
    { cwd, env: codexEnvironment(options) },
    nothing,
  );
  try {
    const forked = await app.request<{ thread: { id: string } }>('thread/fork', {
      threadId: thread,
      cwd,
      ...CODEX_POLICY,
      config: CODEX_CONFIG,
    });
    if (!before) return forked.thread.id;
    const turnId = await turnOf(app, forked.thread.id, before);
    if (!turnId) return undefined;
    await app.request('thread/revert', { threadId: forked.thread.id, beforeTurnId: turnId });
    return forked.thread.id;
  } finally {
    await app.close();
  }
}

// The turn of `thread` that has the user message the platform knows by `messageId`, from the latest back.
async function turnOf(app: AppServer, thread: string, messageId: string) {
  type Page = {
    data: { id: string; items?: { type?: string; clientId?: string | null }[] }[];
    nextCursor?: string | null;
  };
  let cursor: string | null | undefined;
  for (let pages = 0; pages < 100; pages++) {
    const page: Page = await app.request('thread/turns/list', {
      threadId: thread,
      itemsView: 'full',
      sortDirection: 'desc',
      limit: 50,
      ...(cursor ? { cursor } : {}),
    });
    const found = page.data.find((turn) =>
      turn.items?.some((item) => item.type === 'userMessage' && item.clientId === messageId),
    );
    if (found) return found.id;
    cursor = page.nextCursor;
    if (!cursor) return undefined;
  }
  return undefined;
}

// A message as Codex takes it: its words, and pictures given in it rather than by a path on the device.
export type CodexInput =
  { type: 'text'; text: string; text_elements: [] } | { type: 'image'; url: string };
export function codexInput(content: unknown): CodexInput[] {
  const text = (words: string): CodexInput => ({ type: 'text', text: words, text_elements: [] });
  if (typeof content === 'string') return [text(content)];
  if (!Array.isArray(content)) return [text(JSON.stringify(content ?? ''))];
  const input = content.flatMap((block: Record<string, any>): CodexInput[] => {
    if (block?.type === 'text' && typeof block.text === 'string') return [text(block.text)];
    if (block?.type === 'image' && block.source?.type === 'base64')
      return [
        { type: 'image', url: `data:${block.source.media_type};base64,${block.source.data}` },
      ];
    if (block?.type === 'image' && block.source?.type === 'url')
      return [{ type: 'image', url: String(block.source.url) }];
    return [text(JSON.stringify(block))];
  });
  return input.length ? input : [text('')];
}
const textOf = (input: CodexInput[]) =>
  input.map((item) => (item.type === 'text' ? item.text : '')).join('');

// How long Codex has to stop a turn the user stopped, and a run being ended.
const INTERRUPT_MS = 5000;
const DROP_MS = 1500;
// A message Codex holds or took, as Claude Code's input tells of them (see `NativeInput.observe`).
const lifecycle = (id: string, state: 'started') =>
  ({ type: 'command_lifecycle', command_uuid: id, state }) as unknown as SDKMessage;
const ended = (ids: string[], failed: boolean, queued: number) =>
  ({
    type: 'result',
    is_error: failed,
    user_message_uuids: ids,
    queued_turn_count: queued,
  }) as unknown as Extract<SDKMessage, { type: 'result' }>;
// What a question of Codex's reads in the clients: Claude Code's AskUserQuestion, its options as given.
function questionInput(questions: Record<string, any>[]) {
  return {
    questions: questions.map((question) => ({
      question: String(question.question ?? ''),
      header: String(question.header ?? '').slice(0, 12),
      multiSelect: false,
      options: (Array.isArray(question.options) ? question.options : []).map(
        (option: Record<string, any>) => ({
          label: String(option.label ?? ''),
          description: String(option.description ?? ''),
        }),
      ),
    })),
  };
}

export async function runCodex(
  options: CodexOptions,
  run: CodexRun,
): Promise<'completed' | 'failed' | 'cancelled'> {
  const cwd = nativeDirectory(run.dataDir, run.nativeRoot);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const mode = codexMode(run.permissionMode);
  const untimed = countdownOff({ ...process.env, ...options.environment });
  const valid = (payload: EventPayload) => eventPayloadSchema.safeParse(payload).success;
  const emit = (payload: EventPayload) => {
    if (!run.signal.aborted) run.emit(payload);
  };
  const mapper = new CodexStream(emit, run.usage);
  let thread: string | undefined;
  // The turn under way, and the messages it answers; what has not reached Codex yet waits in `waiting`.
  let turn: { id?: string; messages: string[]; startedAt: number } | undefined;
  let starting = false;
  const waiting: { id: string; input: CodexInput[] }[] = [];
  let stopping = false;
  let stoppedRun = false;
  let failed = false;
  let lost: string | undefined;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const answer = (allowed: boolean) => (allowed ? 'accept' : 'decline');
  // The tool an approval is for, made from the request where Codex has not told of the item yet.
  const ensure = (itemId: string, item: Record<string, any>) => {
    if (!mapper.tools.has(itemId)) mapper.accept('item/started', { item: { ...item, id: itemId } });
  };
  async function ask(
    itemId: string,
    waitingFor: 'approval' | 'question',
    why?: { reason?: string; safetyCheck?: boolean },
    timed = false,
  ) {
    if (run.signal.aborted) return { allowed: false } as Awaited<ReturnType<CodexRun['approve']>>;
    const decision = await run.approve(itemId, waitingFor, why, timed);
    if (!decision.allowed) mapper.denied(itemId);
    return decision;
  }
  async function request(method: string, params: Record<string, any>): Promise<unknown> {
    if (thread && params.threadId && params.threadId !== thread)
      throw new RpcError('Not this session’s thread', -32602);
    const reason = typeof params.reason === 'string' && params.reason ? params.reason : undefined;
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const command = innerCommand(String(params.command ?? ''));
        ensure(params.itemId, { type: 'commandExecution', command });
        // As Claude Code is had to ask about a removal on one of the user's computers (removal-check.ts).
        let removal;
        try {
          removal =
            run.execution && command.includes('device')
              ? deviceRemoval(command, run.projectPath)
              : undefined;
        } catch {
          removal = undefined;
        }
        if (!removal && mode === 'bypassPermissions') return { decision: 'accept' };
        const why = removal
          ? { reason: removalReason(removal), safetyCheck: true }
          : reason
            ? { reason }
            : undefined;
        const decision = await ask(
          params.itemId,
          'approval',
          why,
          !!removal && mode === 'bypassPermissions' && !untimed,
        );
        return { decision: answer(decision.allowed) };
      }
      case 'item/fileChange/requestApproval': {
        ensure(params.itemId, { type: 'fileChange', changes: [] });
        if (mode !== 'default') return { decision: 'accept' };
        const decision = await ask(params.itemId, 'approval', reason ? { reason } : undefined);
        return { decision: answer(decision.allowed) };
      }
      case 'item/permissions/requestApproval': {
        const id = `codex-permissions-${params.itemId}`;
        ensure(id, {
          type: 'dynamicToolCall',
          tool: 'RequestPermissions',
          arguments: { permissions: params.permissions ?? {}, ...(reason ? { reason } : {}) },
        });
        const allowed =
          mode === 'bypassPermissions' ||
          (await ask(id, 'approval', reason ? { reason } : undefined)).allowed;
        mapper.accept('item/completed', {
          item: { type: 'dynamicToolCall', id, success: allowed, contentItems: [] },
        });
        return allowed
          ? { permissions: params.permissions ?? {}, scope: 'turn' }
          : { permissions: {} };
      }
      case 'item/tool/requestUserInput': {
        const questions: Record<string, any>[] = Array.isArray(params.questions)
          ? params.questions
          : [];
        const id = `codex-question-${params.itemId}`;
        ensure(id, {
          type: 'dynamicToolCall',
          tool: 'AskUserQuestion',
          arguments: questionInput(questions),
        });
        const decision = await ask(id, 'question');
        const answers = decision.allowed ? (decision.answers ?? {}) : {};
        mapper.accept('item/completed', {
          item: {
            type: 'dynamicToolCall',
            id,
            success: decision.allowed,
            contentItems: Object.values(answers).map((text) => ({ type: 'inputText', text })),
          },
        });
        // An answer the clients give is keyed by the question's text; Codex keys it by the question's ID.
        return {
          answers: Object.fromEntries(
            questions.flatMap((question) => {
              const given = answers[String(question.question ?? '')];
              return given ? [[String(question.id), { answers: [given] }]] : [];
            }),
          ),
        };
      }
      case 'mcpServer/elicitation/request': {
        if (mode === 'bypassPermissions' && toolCallApproval(params))
          return { action: 'accept', content: {} };
        // A form an MCP server asks the user to fill in, asked as the questions any session asks.
        const form = elicitationQuestions(params);
        if (!form) {
          emit({ type: 'native.notice', text: phrase('service:codexRun.elicitation') });
          return { action: 'decline' };
        }
        const id = `codex-elicitation-${randomUUID()}`;
        ensure(id, {
          type: 'dynamicToolCall',
          tool: 'AskUserQuestion',
          arguments: { questions: form.questions },
        });
        const decision = await ask(id, 'question');
        let content: Record<string, unknown> | undefined;
        let refused: string | undefined;
        if (decision.allowed) {
          try {
            content = form.content(decision.answers ?? {});
          } catch (error) {
            refused = error instanceof Error ? error.message : String(error);
          }
        }
        mapper.accept('item/completed', {
          item: {
            type: 'dynamicToolCall',
            id,
            success: !!content,
            contentItems: [
              {
                type: 'inputText',
                text: content ? JSON.stringify(content) : (refused ?? 'declined'),
              },
            ],
          },
        });
        return content ? { action: 'accept', content } : { action: 'decline' };
      }
    }
    throw new RpcError(`Unsupported request ${method}`, -32601);
  }
  // The turn ended: Codex took the messages it answered; whether the run goes on with what waits is the input's call.
  function turnCompleted(params: Record<string, any>) {
    const current = turn;
    if (!current) return;
    turn = undefined;
    const status = String(params.turn?.status ?? 'completed');
    const stopped = stopping;
    stopping = false;
    const error = params.turn?.error?.message ?? mapper.failure;
    mapper.failure = undefined;
    const failedTurn = status === 'failed' && !stopped;
    if (failedTurn) {
      failed = true;
      emit({
        type: 'run.error',
        code: 'codex_turn_failed',
        message: error || 'Codex turn failed.',
      });
    } else failed = false;
    run.input.observe(ended(current.messages, failedTurn, waiting.length));
    const over = run.input.endTurn(
      ended(current.messages, failedTurn, waiting.length),
      false,
      stopped,
    );
    if (stopped && !over)
      emit({ type: 'turn.stopped', reason: phrase('service:stopped.userNative') });
    if (stopped && over) stoppedRun = true;
    const figures = mapper.turnEnded();
    if (!run.signal.aborted)
      run.turnEnded({
        messageId: current.messages.at(-1),
        startedAt: current.startedAt,
        endedAt: Date.now(),
        requests: figures.requests,
        outputTokens: figures.outputTokens,
        promptIds: [],
        background: false,
      });
    if (over || run.signal.aborted) finish();
    else void pump();
  }
  function notification(method: string, params: Record<string, any>) {
    if (thread && params.threadId && params.threadId !== thread) return;
    if (method === 'turn/started' && turn && !turn.id) turn.id = params.turn?.id;
    if (method === 'turn/completed') {
      mapper.accept(method, params);
      turnCompleted(params);
      return;
    }
    if (method === 'thread/compacted' && mapper.compacting)
      mapper.accept('item/completed', { item: { type: 'contextCompaction', id: 'compacted' } });
    mapper.accept(method, params);
  }
  let app: AppServer | undefined;
  // Hands Codex what waits: into the turn under way, or as a turn of its own.
  async function pump() {
    if (!app || !thread || starting || run.signal.aborted || !waiting.length) return;
    if (turn?.id) {
      const current = turn;
      while (waiting.length && turn === current) {
        const message = waiting.shift()!;
        try {
          await app.request('turn/steer', {
            threadId: thread,
            expectedTurnId: current.id,
            input: message.input,
            // The platform's ID of the message, by which a fork finds where it was.
            clientUserMessageId: message.id,
          });
          current.messages.push(message.id);
          run.input.observe(lifecycle(message.id, 'started'));
        } catch {
          // The turn ended meanwhile: the message starts the next one, once that turn is over.
          waiting.unshift(message);
          if (!turn) void pump();
          return;
        }
      }
      return;
    }
    if (turn) return;
    starting = true;
    const messages = waiting.splice(0);
    turn = { messages: messages.map((message) => message.id), startedAt: Date.now() };
    try {
      if (messages.length === 1 && textOf(messages[0]!.input).trim() === '/compact') {
        mapper.compacting = true;
        await app.request('thread/compact/start', { threadId: thread });
      } else {
        const started = await app.request<{ turn?: { id?: string } }>('turn/start', {
          threadId: thread,
          input: messages.flatMap((message) => message.input),
          clientUserMessageId: messages[0]!.id,
          ...(run.model ? { model: run.model } : {}),
          ...(run.effort ? { effort: run.effort } : {}),
          summary: 'auto',
          ...CODEX_POLICY,
          sandbox: undefined,
          sandboxPolicy: { type: 'dangerFullAccess' },
        });
        if (turn && !turn.id) turn.id = started.turn?.id;
      }
      for (const message of messages) run.input.observe(lifecycle(message.id, 'started'));
    } catch (error) {
      turn = undefined;
      failed = true;
      emit({
        type: 'run.error',
        code: 'codex_turn_failed',
        message: error instanceof Error ? error.message : 'Codex did not start the turn.',
      });
      run.input.endTurn(
        ended(
          messages.map((message) => message.id),
          true,
          0,
        ),
      );
      finish();
    } finally {
      starting = false;
    }
    if (turn?.id) void pump();
  }
  const stop = () => {
    run.input.seal();
    const current = turn;
    const closing = app;
    if (closing && thread && current?.id)
      void closing
        .request('turn/interrupt', { threadId: thread, turnId: current.id }, DROP_MS)
        .catch(() => {})
        .finally(finish);
    else finish();
  };
  run.signal.addEventListener('abort', stop, { once: true });
  try {
    if (run.signal.aborted) return 'cancelled';
    try {
      ({ app } = await startAppServer(
        codexCommand(options),
        { cwd, env: codexEnvironment(options, run.ssh) },
        {
          notification,
          request,
          closed: (reason) => {
            if (reason === 'closed') return;
            lost = reason;
            finish();
          },
        },
      ));
    } catch (error) {
      emit({
        type: 'run.error',
        code: 'codex_unavailable',
        ...said(
          phrase('service:codexRun.cannotStart', {
            detail: error instanceof Error ? error.message : String(error),
          }),
        ),
      });
      return 'failed';
    }
    const running = app;
    const { capabilities, signedOut } = await readCapabilities(running).catch(() => ({
      capabilities: undefined,
      signedOut: false,
    }));
    if (capabilities) emit(capabilities);
    if (signedOut) {
      emit({
        type: 'run.error',
        code: 'codex_login_required',
        ...said(phrase('service:codexRun.login')),
      });
      return 'failed';
    }
    const instructions = codexInstructions(
      run.projectPath,
      run.sessionId,
      run.execution,
      options.help,
      run.mcpPrompt,
      run.memory?.shared,
    );
    const mcp = codexMcpConfig(run.mcpServers);
    const settings = {
      cwd,
      ...CODEX_POLICY,
      developerInstructions: instructions,
      ...(run.model ? { model: run.model } : {}),
      config: { ...CODEX_CONFIG, ...(mcp ? { mcp_servers: mcp } : {}) },
    };
    let started: { thread: { id: string; model?: string; cliVersion?: string } } & {
      model?: string;
      reasoningEffort?: string | null;
    };
    try {
      started = run.thread
        ? await running.request('thread/resume', {
            threadId: run.thread,
            excludeTurns: true,
            ...settings,
          })
        : await running.request('thread/start', { ...settings, threadSource: 'user' });
    } catch (error) {
      emit({
        type: 'run.error',
        code: run.thread ? 'native_context_missing' : 'codex_thread_failed',
        ...said(
          phrase(run.thread ? 'service:codexRun.threadMissing' : 'service:codexRun.threadFailed', {
            detail: error instanceof Error ? error.message : String(error),
          }),
        ),
      });
      return 'failed';
    }
    thread = started.thread.id;
    if (!run.thread) run.bindThread(thread);
    mapper.model = started.model ?? started.thread.model ?? '';
    const session: EventPayload = {
      type: 'native.session',
      nativeSessionId: thread,
      model: mapper.model,
      version: started.thread.cliVersion ?? '',
      requestedPermissionMode: run.permissionMode,
      permissionMode: mode,
      requestedEffort: run.effort ?? null,
      ...(started.reasoningEffort && EFFORTS.has(started.reasoningEffort)
        ? { effort: started.reasoningEffort as Effort }
        : {}),
    };
    if (valid(session)) emit(session);
    run.controls.interrupt = async () => {
      if (stopping || !turn?.id || !thread) return;
      stopping = true;
      await running.request('turn/interrupt', { threadId: thread, turnId: turn.id }, INTERRUPT_MS);
    };
    // A message Codex has not been handed yet may be taken back; one in its turn may not.
    run.input.recall = async (id) => {
      const at = waiting.findIndex((message) => message.id === id);
      if (at < 0) return false;
      waiting.splice(at, 1);
      return true;
    };
    void (async () => {
      for await (const message of run.input.stream()) {
        waiting.push({ id: message.uuid!, input: codexInput(message.message.content) });
        void pump();
      }
    })().catch(() => {});
    await done;
  } finally {
    run.signal.removeEventListener('abort', stop);
    run.controls.interrupt = undefined;
    run.input.recall = undefined;
    run.input.close();
    await app?.close();
  }
  if (thread) {
    const context: EventPayload = {
      type: 'native.context',
      nativeSessionId: thread,
      persisted: true,
      updatedAt: new Date().toISOString(),
    };
    if (valid(context)) run.emit(context);
  }
  for (const tool of mapper.tools.values())
    if (!tool.finished) {
      const { message: output, phrase: note } = said(phrase('service:tool.endedUnknown'));
      run.emit({
        type: 'tool.result',
        toolId: tool.id,
        status: 'unknown',
        output,
        phrase: note,
        exitCode: null,
      });
    }
  if (run.signal.aborted || stoppedRun) return 'cancelled';
  if (lost) {
    run.emit({
      type: 'run.error',
      code: 'cli_process_failed',
      ...said(phrase('service:codexRun.exited', { detail: lost })),
    });
    return 'failed';
  }
  return failed ? 'failed' : 'completed';
}
