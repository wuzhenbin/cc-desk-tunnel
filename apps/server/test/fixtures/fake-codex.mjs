#!/usr/bin/env node
// A stand-in for `codex app-server`: the JSON-RPC of the real one, as far as the service uses it, with a scripted
// model. What a turn does depends on the words of its first message:
//   "run <command>"  runs a command, after asking for approval
//   "edit"           changes a file, after asking for approval
//   "plan"           updates the plan
//   "slow"           works until it is interrupted, taking what is steered into it
//   "ask"            asks the user a question
//   "form"           an MCP server asks the user to fill in a form
//   "fail"           ends the turn as failed
//   otherwise        replies "Codex heard: <text>"
// Every request it receives is written to $FAKE_CODEX_LOG, one method a line; threads are kept in $FAKE_CODEX_HOME so
// that a later process takes them up, as the real one does.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

if (process.argv[2] === '--remote') await tui();
if (process.argv[2] !== 'app-server') process.exit(2);
// The TUI of a Codex session's terminal, as far as the service sees it: a client of the app-server the bridge of
// `--remote` reaches. It takes up the thread `resume` names or starts one, sends what $FAKE_CODEX_TUI_SAY says as a turn
// (default "from the terminal"), accepts what it is asked, prints what Codex replied, and ends on "q" typed.
async function tui() {
  const { WebSocket } = await import('ws');
  const args = process.argv.slice(2);
  const url = args[1];
  const token = process.env[args[3]];
  const resume = args.includes('resume') ? args[args.indexOf('resume') + 1] : undefined;
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  let next = 1;
  const answers = new Map();
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = next++;
      answers.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  let reply = '';
  let ended;
  const turnEnded = new Promise((resolve) => (ended = resolve));
  ws.on('message', (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.id !== undefined && message.method) {
      process.env.FAKE_CODEX_LOG &&
        appendFileSync(process.env.FAKE_CODEX_LOG, `tui asked ${message.method}\n`);
      ws.send(JSON.stringify({ id: message.id, result: { decision: 'accept' } }));
      return;
    }
    if (message.id !== undefined) {
      answers.get(message.id)?.(message);
      answers.delete(message.id);
      return;
    }
    if (message.method === 'item/agentMessage/delta') reply += message.params.delta;
    if (message.method === 'turn/completed') ended();
  });
  await request('initialize', { clientInfo: { name: 'codex-tui', version: '0' } });
  ws.send(JSON.stringify({ method: 'initialized' }));
  const opened = resume
    ? await request('thread/resume', { threadId: resume })
    : await request('thread/start', { cwd: '/tui/own/cwd' });
  const thread = opened.result.thread.id;
  await request('turn/start', {
    threadId: thread,
    input: [{ type: 'text', text: process.env.FAKE_CODEX_TUI_SAY || 'from the terminal' }],
  });
  await turnEnded;
  process.stdout.write(`TUI got: ${reply}\r\n`);
  process.stdin.setRawMode?.(true);
  process.stdin.on('data', (data) => {
    if (String(data).includes('q')) {
      ws.close();
      process.exit(0);
    }
  });
  await new Promise(() => {});
}
const log = (line) =>
  process.env.FAKE_CODEX_LOG && appendFileSync(process.env.FAKE_CODEX_LOG, line + '\n');
const home = process.env.FAKE_CODEX_HOME ?? join(process.cwd(), '.fake-codex');
mkdirSync(home, { recursive: true });
const threadsFile = join(home, 'threads.json');
const threads = () =>
  existsSync(threadsFile) ? JSON.parse(readFileSync(threadsFile, 'utf8')) : {};
const keep = (id, value) =>
  writeFileSync(threadsFile, JSON.stringify({ ...threads(), [id]: value }));
const write = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const notify = (method, params) => write({ method, params });
let nextRequest = 1000;
const waiting = new Map();
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextRequest++;
    waiting.set(id, resolve);
    write({ id, method, params });
  });
const signedOut = process.env.FAKE_CODEX_SIGNED_OUT === '1';
let thread;
let turn;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const threadOf = (id, extra = {}) => ({
  id,
  cliVersion: '0.179.0',
  model: 'gpt-fake',
  cwd: process.cwd(),
  status: { type: 'idle' },
  ...extra,
});
const usage = (output) => ({
  threadId: thread,
  turnId: turn?.id,
  tokenUsage: {
    total: {
      totalTokens: 120,
      inputTokens: 100,
      cachedInputTokens: 40,
      outputTokens: output,
      reasoningOutputTokens: 0,
    },
    last: {
      totalTokens: 120,
      inputTokens: 100,
      cachedInputTokens: 40,
      outputTokens: output,
      reasoningOutputTokens: 0,
    },
    modelContextWindow: 1000,
  },
});
async function reply(text) {
  const id = 'msg_' + randomUUID();
  notify('item/started', {
    threadId: thread,
    turnId: turn.id,
    item: { type: 'agentMessage', id, text: '' },
  });
  for (const part of text.match(/.{1,8}/gsu) ?? [])
    notify('item/agentMessage/delta', {
      threadId: thread,
      turnId: turn.id,
      itemId: id,
      delta: part,
    });
  notify('item/completed', {
    threadId: thread,
    turnId: turn.id,
    item: { type: 'agentMessage', id, text, phase: 'final_answer' },
  });
}
function end(status, error) {
  const done = turn;
  if (!done || done.over) return;
  done.over = true;
  notify('thread/tokenUsage/updated', usage(7));
  notify('turn/completed', {
    threadId: thread,
    turn: { id: done.id, items: [], status, error: error ? { message: error } : null },
  });
  const record = threads()[thread] ?? { turns: 0 };
  keep(thread, {
    ...record,
    turns: record.turns + 1,
    last: done.text,
    history: [
      ...(record.history ?? []),
      { id: done.id, clientId: done.clientId ?? null, text: done.text },
    ],
  });
  turn = undefined;
}
async function work(text) {
  notify('turn/started', {
    threadId: thread,
    turn: { id: turn.id, items: [], status: 'inProgress' },
  });
  const current = turn;
  if (text === 'compact') {
    notify('item/started', {
      threadId: thread,
      turnId: current.id,
      item: { type: 'contextCompaction', id: 'cc1' },
    });
    notify('item/completed', {
      threadId: thread,
      turnId: current.id,
      item: { type: 'contextCompaction', id: 'cc1' },
    });
    notify('thread/compacted', { threadId: thread, turnId: current.id });
    return end('completed');
  }
  const run = /^run (.+)$/s.exec(text);
  if (run) {
    const itemId = 'exec-' + randomUUID();
    const command = `/bin/bash -lc '${run[1].replaceAll("'", "'\\''")}'`;
    notify('item/started', {
      threadId: thread,
      turnId: current.id,
      item: {
        type: 'commandExecution',
        id: itemId,
        command,
        status: 'inProgress',
        commandActions: [],
        cwd: process.cwd(),
      },
    });
    const answer = await ask('item/commandExecution/requestApproval', {
      threadId: thread,
      turnId: current.id,
      itemId,
      command,
      startedAtMs: Date.now(),
    });
    log(`decision ${answer.result?.decision}`);
    if (answer.result?.decision === 'accept') {
      notify('item/commandExecution/outputDelta', {
        threadId: thread,
        turnId: current.id,
        itemId,
        delta: 'ran\n',
      });
      notify('item/completed', {
        threadId: thread,
        turnId: current.id,
        item: {
          type: 'commandExecution',
          id: itemId,
          command,
          status: 'completed',
          aggregatedOutput: 'ran\n',
          exitCode: 0,
          commandActions: [],
          cwd: process.cwd(),
        },
      });
      await reply('Command done.');
    } else {
      notify('item/completed', {
        threadId: thread,
        turnId: current.id,
        item: {
          type: 'commandExecution',
          id: itemId,
          command,
          status: 'declined',
          commandActions: [],
          cwd: process.cwd(),
        },
      });
      await reply('Not run.');
    }
    return end('completed');
  }
  if (text === 'edit') {
    const itemId = 'patch-' + randomUUID();
    const changes = [
      { path: '/tmp/a.txt', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+new\n' },
    ];
    notify('item/started', {
      threadId: thread,
      turnId: current.id,
      item: { type: 'fileChange', id: itemId, changes, status: 'inProgress' },
    });
    const answer = await ask('item/fileChange/requestApproval', {
      threadId: thread,
      turnId: current.id,
      itemId,
      startedAtMs: Date.now(),
    });
    log(`decision ${answer.result?.decision}`);
    const accepted = answer.result?.decision === 'accept';
    notify('item/completed', {
      threadId: thread,
      turnId: current.id,
      item: {
        type: 'fileChange',
        id: itemId,
        changes,
        status: accepted ? 'completed' : 'declined',
      },
    });
    return end('completed');
  }
  if (text === 'plan') {
    notify('turn/plan/updated', {
      threadId: thread,
      turnId: current.id,
      plan: [
        { step: 'Read', status: 'completed' },
        { step: 'Write', status: 'inProgress' },
      ],
    });
    await reply('Planned.');
    return end('completed');
  }
  if (text === 'ask') {
    const itemId = 'ask-' + randomUUID();
    const answer = await ask('item/tool/requestUserInput', {
      threadId: thread,
      turnId: current.id,
      itemId,
      isBlocking: true,
      questions: [
        {
          id: 'q1',
          header: 'Pick',
          question: 'Which one?',
          options: [
            { label: 'A', description: 'first' },
            { label: 'B', description: 'second' },
          ],
        },
      ],
    });
    log(`answers ${JSON.stringify(answer.result?.answers)}`);
    await reply('Thanks.');
    return end('completed');
  }
  if (text === 'form') {
    const answer = await ask('mcpServer/elicitation/request', {
      threadId: thread,
      turnId: current.id,
      serverName: 'tickets',
      mode: 'form',
      message: 'File a ticket',
      requestedSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', title: 'Title' },
          urgent: { type: 'boolean', title: 'Urgent' },
          count: { type: 'integer', title: 'Count' },
          kind: { type: 'string', title: 'Kind', enum: ['bug', 'idea'] },
        },
        required: ['title', 'urgent'],
      },
    });
    log(`elicitation ${JSON.stringify(answer.result)}`);
    await reply('Filed.');
    return end('completed');
  }
  // Codex's own approval before an MCP tool call, as 0.179 asks it: a form with no fields, marked in _meta.
  if (text === 'mcp tool') {
    const answer = await ask('mcpServer/elicitation/request', {
      threadId: thread,
      turnId: current.id,
      serverName: 'secret',
      mode: 'form',
      message: 'Allow the secret MCP server to run tool "secret_word"?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'] },
    });
    log(`tool approval ${JSON.stringify(answer.result)}`);
    await reply('Called.');
    return end('completed');
  }
  if (text === 'fail') {
    notify('error', {
      threadId: thread,
      turnId: current.id,
      willRetry: false,
      error: { message: 'model exploded' },
    });
    return end('failed', 'model exploded');
  }
  if (text === 'slow') {
    for (let index = 0; index < 600 && !current.over; index++) {
      await pause(50);
      if (current.interrupted) {
        await reply('Stopped.');
        return end('interrupted');
      }
    }
    return;
  }
  await reply(`Codex heard: ${text}`);
  end('completed');
}
const methods = {
  initialize: () => ({
    userAgent: 'fake/0.179.0',
    codexHome: home,
    platformFamily: 'unix',
    platformOs: 'linux',
  }),
  'model/list': () => ({
    data: [
      {
        id: 'gpt-fake',
        model: 'gpt-fake',
        displayName: 'GPT Fake',
        description: 'The fake one',
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low' },
          { reasoningEffort: 'high' },
          { reasoningEffort: 'ultra' },
        ],
      },
      {
        id: 'gpt-hidden',
        model: 'gpt-hidden',
        displayName: 'Hidden',
        hidden: true,
        isDefault: false,
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [],
      },
    ],
  }),
  'account/read': () =>
    signedOut
      ? { account: null, requiresOpenaiAuth: true }
      : {
          account: { type: 'chatgpt', email: 'codex@example.com', planType: 'pro' },
          requiresOpenaiAuth: true,
        },
  'account/rateLimits/read': () => ({
    rateLimits: {
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1767225600 },
      secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1767830400 },
      planType: 'pro',
    },
  }),
  'thread/start': (params) => {
    thread = randomUUID();
    keep(thread, {
      turns: 0,
      instructions: params.developerInstructions,
      approvalPolicy: params.approvalPolicy,
      sandbox: params.sandbox,
      mcp: params.config?.mcp_servers,
      loginShell: params.config?.allow_login_shell,
    });
    notify('thread/started', { thread: threadOf(thread) });
    return { thread: threadOf(thread), model: 'gpt-fake', reasoningEffort: 'medium' };
  },
  'thread/resume': (params) => {
    if (!threads()[params.threadId]) throw new Error(`no thread ${params.threadId}`);
    thread = params.threadId;
    return { thread: threadOf(thread), model: 'gpt-fake', reasoningEffort: 'medium' };
  },
  'thread/fork': (params) => {
    const source = threads()[params.threadId];
    if (!source) throw new Error(`no thread ${params.threadId}`);
    const id = randomUUID();
    keep(id, { ...source, forkedFrom: params.threadId });
    return { thread: threadOf(id, { forkedFromId: params.threadId }) };
  },
  'thread/read': (params) => {
    const record = threads()[params.threadId];
    if (!record) throw new Error(`no thread ${params.threadId}`);
    return {
      thread: threadOf(params.threadId, {
        name: record.name ?? null,
        preview: record.history?.[0]?.text ?? '',
      }),
    };
  },
  'thread/turns/list': (params) => {
    const record = threads()[params.threadId];
    if (!record) throw new Error(`no thread ${params.threadId}`);
    const history = record.history ?? [];
    return {
      data: (params.sortDirection === 'desc' ? [...history].reverse() : history).map((item) => ({
        id: item.id,
        status: 'completed',
        items: [
          {
            type: 'userMessage',
            id: `user-${item.id}`,
            clientId: item.clientId,
            content: [{ type: 'text', text: item.text, text_elements: [] }],
          },
        ],
      })),
      nextCursor: null,
    };
  },
  'thread/revert': (params) => {
    const record = threads()[params.threadId];
    if (!record) throw new Error(`no thread ${params.threadId}`);
    const history = record.history ?? [];
    const at = history.findIndex((item) => item.id === params.beforeTurnId);
    if (at < 0) throw new Error(`no turn ${params.beforeTurnId}`);
    keep(params.threadId, {
      ...record,
      history: history.slice(0, at),
      turns: at,
      last: history[at - 1]?.text,
    });
    log(`revert ${at}`);
    return { thread: threadOf(params.threadId) };
  },
  'turn/start': (params) => {
    if (params.threadId !== thread) throw new Error('not this thread');
    if (turn) throw new Error('a turn is under way');
    const text = params.input.map((item) => item.text).join('\n');
    turn = { id: randomUUID(), text, clientId: params.clientUserMessageId };
    log(`turn ${text}`);
    setImmediate(() => void work(text));
    return { turn: { id: turn.id, items: [], status: 'inProgress' } };
  },
  'turn/steer': (params) => {
    if (!turn || params.expectedTurnId !== turn.id) throw new Error('no active turn');
    log(`steer ${params.input.map((item) => item.text).join('\n')}`);
    return { turnId: turn.id };
  },
  'turn/interrupt': (params) => {
    if (turn && params.turnId === turn.id) turn.interrupted = true;
    return {};
  },
  'thread/compact/start': (params) => {
    if (params.threadId !== thread) throw new Error('not this thread');
    turn = { id: randomUUID(), text: 'compact' };
    setImmediate(() => void work('compact'));
    return {};
  },
};
createInterface({ input: process.stdin })
  .on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method === 'initialized') return;
    if (message.method === undefined && waiting.has(message.id)) {
      const resolve = waiting.get(message.id);
      waiting.delete(message.id);
      return resolve(message);
    }
    log(message.method);
    const method = methods[message.method];
    if (!method)
      return write({
        id: message.id,
        error: { code: -32601, message: `unknown ${message.method}` },
      });
    try {
      write({ id: message.id, result: method(message.params ?? {}) });
    } catch (error) {
      write({ id: message.id, error: { code: -32600, message: error.message } });
    }
  })
  .on('close', () => process.exit(0));
