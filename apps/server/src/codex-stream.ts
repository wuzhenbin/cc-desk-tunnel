import { randomUUID } from 'node:crypto';
import type { EventPayload } from '@cc-desk-tunnel/protocol';

// What Codex's app-server tells of a turn, as the events every client already shows for Claude Code: replies and
// reasoning summaries as they stream, each item that does something as a tool call with the name and input of the
// Claude Code tool it is most like (a command as Bash, a file change as Edit with its diff, the plan as TodoWrite,
// which the clients' task list follows), so that a Codex session reads like any other. A notification or item of a
// kind this does not know is passed over: newer Codex adds them (docs/feature/codex-adapter).

type Item = { type: string; id: string; [key: string]: any };
export type CodexTool = {
  id: string;
  name: string;
  input: string;
  finished: boolean;
  denied?: boolean;
};
// One model request's tokens, as Codex reports them after it (`thread/tokenUsage/updated`, `last`).
export type CodexRequest = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

const words = (value: unknown) => (typeof value === 'string' ? value : '');
const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

// The command a model gave, without the login shell Codex wraps it in (`/bin/zsh -lc '…'`).
export function innerCommand(command: string) {
  const wrapped = /^\S*\/?(?:ba|z|da)?sh\s+-l?c\s+([\s\S]+)$/.exec(command.trim());
  if (!wrapped) return command;
  const quoted = wrapped[1]!.trim();
  if (quoted.startsWith("'") && quoted.endsWith("'") && quoted.length >= 2)
    return quoted.slice(1, -1).replaceAll(`'\\''`, "'").replaceAll(`'"'"'`, "'");
  if (quoted.startsWith('"') && quoted.endsWith('"') && quoted.length >= 2)
    return quoted.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
  return quoted;
}

// What a unified diff takes out and puts in, as an edit of Claude Code's would say it, for the clients to count.
export function diffEdit(diff: string) {
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('---') || line.startsWith('+++')) continue;
    if (line.startsWith('-')) removed.push(line.slice(1));
    else if (line.startsWith('+')) added.push(line.slice(1));
  }
  return { old_string: removed.join('\n'), new_string: added.join('\n') };
}

const PLAN_STATUS: Record<string, string> = {
  pending: 'pending',
  inProgress: 'in_progress',
  in_progress: 'in_progress',
  completed: 'completed',
};

export class CodexStream {
  tools = new Map<string, CodexTool>();
  // Codex's item IDs, which are not UUIDs, and the message ID each reply or reasoning goes under.
  private messages = new Map<string, string>();
  private streamed = new Set<string>();
  private plans = 0;
  // The tokens of the context as the last request left it, and the window it fills.
  context?: { model: string; usedTokens: number; windowTokens: number };
  model = '';
  // A manual compaction asked for (`thread/compact/start`), which the next compaction item is.
  compacting = false;
  // Codex's errors of the turn under way that it gave up retrying, said once it ends.
  failure?: string;
  // Model requests of the turn under way, and their output tokens.
  requests = 0;
  outputTokens = 0;
  private emit: (event: EventPayload) => void;
  private request?: (request: CodexRequest) => void;
  constructor(emit: (event: EventPayload) => void, request?: (request: CodexRequest) => void) {
    this.emit = emit;
    this.request = request;
  }
  private messageId(itemId: string) {
    let id = this.messages.get(itemId);
    if (!id) {
      id = randomUUID();
      this.messages.set(itemId, id);
    }
    return id;
  }
  private tool(id: string, name: string, input: Record<string, unknown>) {
    const known = this.tools.get(id);
    const text = JSON.stringify(input, null, 2);
    if (known) {
      // An item is told again as it completes: only what it says anew is passed on.
      if (known.input !== text && !known.finished) {
        known.input = text;
        this.emit({ type: 'tool.input', toolId: id, input: text });
      }
      return known;
    }
    const tool = { id, name, input: text, finished: false };
    this.tools.set(id, tool);
    this.emit({ type: 'tool.requested', toolId: id, name, input: text, target: 'Linux' });
    return tool;
  }
  private result(
    id: string,
    status: 'completed' | 'denied' | 'cancelled' | 'failed' | 'unknown',
    output: string,
    exitCode: number | null = null,
  ) {
    const tool = this.tools.get(id);
    if (!tool || tool.finished) return;
    tool.finished = true;
    this.emit({
      type: 'tool.result',
      toolId: id,
      status: tool.denied && status !== 'completed' ? 'denied' : status,
      output,
      exitCode,
    });
  }
  // The tool call an item stands for, and its input; none for what is no call.
  private started(item: Item) {
    switch (item.type) {
      case 'commandExecution': {
        const command = innerCommand(words(item.command));
        return this.tool(item.id, 'Bash', { command });
      }
      case 'fileChange': {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const first = changes[0];
        return this.tool(item.id, 'Edit', {
          file_path: words(first?.path),
          ...(changes.length > 1
            ? { files: changes.map((change: Item) => words(change.path)) }
            : {}),
          edits: changes.map((change: Item) => diffEdit(words(change.diff))),
        });
      }
      case 'mcpToolCall':
        return this.tool(
          item.id,
          `mcp__${words(item.server) || 'mcp'}__${words(item.tool) || 'tool'}`,
          item.arguments && typeof item.arguments === 'object' ? item.arguments : {},
        );
      case 'dynamicToolCall':
        return this.tool(
          item.id,
          words(item.tool) || 'tool',
          item.arguments && typeof item.arguments === 'object' ? item.arguments : {},
        );
      case 'webSearch':
        return this.tool(item.id, 'WebSearch', { query: words(item.query) });
      case 'collabAgentToolCall': {
        const prompt = words(item.prompt);
        return this.tool(item.id, 'Agent', {
          description: prompt.split('\n')[0]!.slice(0, 120) || words(item.tool),
          prompt,
          ...(item.model ? { model: item.model } : {}),
        });
      }
      case 'imageView':
        return this.tool(item.id, 'Read', { file_path: words(item.path) });
      case 'imageGeneration':
        return this.tool(item.id, 'ImageGeneration', { prompt: words(item.revisedPrompt) });
    }
    return undefined;
  }
  private completed(item: Item) {
    switch (item.type) {
      case 'agentMessage': {
        if (!this.streamed.has(item.id) && words(item.text))
          this.emit({ type: 'text.delta', messageId: this.messageId(item.id), text: item.text });
        return;
      }
      case 'reasoning': {
        const summary = (Array.isArray(item.summary) ? item.summary : []).filter(
          (part: unknown) => typeof part === 'string' && part,
        );
        if (!this.streamed.has(item.id) && summary.length)
          this.emit({
            type: 'thinking.delta',
            messageId: this.messageId(item.id),
            text: summary.join('\n\n'),
          });
        return;
      }
      case 'contextCompaction':
        this.emit({
          type: 'native.compact',
          trigger: this.compacting ? 'manual' : 'auto',
          previousTokens: this.context?.usedTokens ?? null,
        });
        this.compacting = false;
        return;
      case 'commandExecution': {
        this.started(item);
        const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null;
        const status =
          item.status === 'declined'
            ? 'denied'
            : item.status === 'failed' || (exitCode !== null && exitCode !== 0)
              ? 'failed'
              : item.status === 'completed'
                ? 'completed'
                : 'unknown';
        this.result(item.id, status, words(item.aggregatedOutput), exitCode);
        return;
      }
      case 'fileChange': {
        this.started(item);
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const diff = changes
          .map((change: Item) => `${words(change.path)}\n${words(change.diff)}`)
          .join('\n');
        this.result(
          item.id,
          item.status === 'declined'
            ? 'denied'
            : item.status === 'failed'
              ? 'failed'
              : item.status === 'completed'
                ? 'completed'
                : 'unknown',
          diff,
        );
        return;
      }
      case 'mcpToolCall': {
        this.started(item);
        const content = Array.isArray(item.result?.content) ? item.result.content : [];
        const text = content
          .map((part: Item) => (part?.type === 'text' ? words(part.text) : JSON.stringify(part)))
          .join('\n');
        if (item.error)
          this.result(item.id, 'failed', words(item.error.message) || 'MCP tool call failed');
        else this.result(item.id, item.status === 'failed' ? 'failed' : 'completed', text);
        return;
      }
      case 'dynamicToolCall': {
        this.started(item);
        const content = Array.isArray(item.contentItems) ? item.contentItems : [];
        this.result(
          item.id,
          item.success === false ? 'failed' : 'completed',
          content.map((part: Item) => words(part.text)).join('\n'),
        );
        return;
      }
      case 'webSearch': {
        this.started(item);
        this.result(
          item.id,
          'completed',
          Array.isArray(item.results) ? JSON.stringify(item.results, null, 2) : '',
        );
        return;
      }
      case 'collabAgentToolCall': {
        this.started(item);
        this.result(
          item.id,
          item.status === 'failed'
            ? 'failed'
            : item.status === 'interrupted'
              ? 'cancelled'
              : 'completed',
          '',
        );
        return;
      }
      case 'imageView':
      case 'imageGeneration': {
        this.started(item);
        this.result(item.id, item.status === 'failed' ? 'failed' : 'completed', '');
        return;
      }
    }
  }
  // The plan as it stands, as a TodoWrite call of the whole list, which the clients' task list replaces with it.
  private plan(params: Record<string, any>) {
    const steps = Array.isArray(params.plan) ? params.plan : [];
    const todos = steps
      .filter((step: Item) => words(step?.step))
      .map((step: Item) => ({
        content: words(step.step),
        status: PLAN_STATUS[words(step.status)] ?? 'pending',
        activeForm: words(step.step),
      }));
    const id = `codex-plan-${++this.plans}`;
    this.tool(id, 'TodoWrite', {
      todos,
      ...(words(params.explanation) ? { explanation: params.explanation } : {}),
    });
    this.result(id, 'completed', 'Plan updated');
  }
  private usage(params: Record<string, any>) {
    const usage = params.tokenUsage ?? {};
    const last = usage.last ?? {};
    const window = number(usage.modelContextWindow);
    const used = number(last.inputTokens) + number(last.outputTokens);
    if (window > 0) this.context = { model: this.model, usedTokens: used, windowTokens: window };
    this.requests++;
    this.outputTokens += number(last.outputTokens);
    // Codex counts cached input within its input; the call log keeps them apart, as Claude Code reports them.
    const cached = number(last.cachedInputTokens);
    this.request?.({
      model: this.model || 'codex',
      inputTokens: Math.max(0, number(last.inputTokens) - cached),
      outputTokens: number(last.outputTokens),
      cacheReadTokens: cached,
      cacheWriteTokens: number(last.cacheWriteInputTokens),
    });
    const total = usage.total ?? {};
    const measuredAt = new Date().toISOString();
    this.emit({
      type: 'native.metrics',
      context: this.context
        ? {
            model: this.context.model || 'codex',
            usedTokens: this.context.usedTokens,
            windowTokens: this.context.windowTokens,
            percentage: Math.min(
              100,
              Math.round((this.context.usedTokens / this.context.windowTokens) * 1000) / 10,
            ),
            measuredAt,
            categories: [],
          }
        : null,
      usage: {
        costUsd: null,
        inputTokens: Math.max(0, number(total.inputTokens) - number(total.cachedInputTokens)),
        outputTokens: number(total.outputTokens),
        cacheReadTokens: number(total.cachedInputTokens),
        cacheWriteTokens: number(total.cacheWriteInputTokens),
        measuredAt,
      },
    });
  }
  // One notification of the app-server's, for the thread this run holds.
  accept(method: string, params: Record<string, any>) {
    switch (method) {
      case 'item/started': {
        const item = params.item as Item | undefined;
        if (item?.id) this.started(item);
        return;
      }
      case 'item/completed': {
        const item = params.item as Item | undefined;
        if (item?.id) this.completed(item);
        return;
      }
      case 'item/agentMessage/delta':
        if (!words(params.delta)) return;
        this.streamed.add(words(params.itemId));
        this.emit({
          type: 'text.delta',
          messageId: this.messageId(words(params.itemId)),
          text: params.delta,
        });
        return;
      case 'item/reasoning/summaryTextDelta':
        if (!words(params.delta)) return;
        this.streamed.add(words(params.itemId));
        this.emit({
          type: 'thinking.delta',
          messageId: this.messageId(words(params.itemId)),
          text: params.delta,
        });
        return;
      case 'item/reasoning/summaryPartAdded':
        if (this.streamed.has(words(params.itemId)))
          this.emit({
            type: 'thinking.delta',
            messageId: this.messageId(words(params.itemId)),
            text: '\n\n',
          });
        return;
      case 'item/commandExecution/outputDelta': {
        const tool = this.tools.get(words(params.itemId));
        if (tool && !tool.finished && words(params.delta))
          this.emit({ type: 'tool.output', toolId: tool.id, stream: 'stdout', text: params.delta });
        return;
      }
      case 'turn/plan/updated':
        this.plan(params);
        return;
      case 'thread/tokenUsage/updated':
        this.usage(params);
        return;
      case 'thread/name/updated': {
        const title = words(params.threadName).trim().slice(0, 120);
        if (title) this.emit({ type: 'native.title', title });
        return;
      }
      case 'model/rerouted':
        if (words(params.toModel)) this.model = params.toModel;
        return;
      case 'error': {
        const message = words(params.error?.message) || 'Codex error';
        if (params.willRetry) this.emit({ type: 'native.notice', text: message });
        else this.failure = message;
        return;
      }
      case 'warning':
      case 'configWarning':
      case 'deprecationNotice': {
        const text = words(params.message) || words(params.summary);
        if (text) this.emit({ type: 'native.notice', text });
        return;
      }
    }
  }
  // A turn ended: what it leaves of its counts is given and they start again.
  turnEnded() {
    const figures = { requests: this.requests, outputTokens: this.outputTokens };
    this.requests = 0;
    this.outputTokens = 0;
    return figures;
  }
  denied(itemId: string) {
    const tool = this.tools.get(itemId);
    if (tool) tool.denied = true;
  }
}
