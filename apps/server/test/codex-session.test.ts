import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, serverMessageSchema, tasksOf } from '@cc-desk-tunnel/protocol';
import type { EventPayload, ServerMessage } from '@cc-desk-tunnel/protocol';
import { EMPTY, elicitationQuestions } from '../src/codex-elicitation.ts';
import { CodexStream, diffEdit, innerCommand } from '../src/codex-stream.ts';
import { codexCapabilities, codexInput, codexMode } from '../src/codex-run.ts';
import { sessions as codexChannelSessions } from '../src/codex.ts';
import { createProxyServer } from '../src/server.ts';
import { take, until } from './fixtures/wait.ts';

const fake = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
chmodSync(fake, 0o755);
// The stand-in runs on the Node that runs the tests, wherever that is.
process.env.PATH = `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`;

test('the command Codex runs is shown without the login shell it wraps it in', () => {
  assert.equal(
    innerCommand(`/bin/zsh -lc 'echo hi > out.txt && cat out.txt'`),
    'echo hi > out.txt && cat out.txt',
  );
  assert.equal(innerCommand(`bash -lc 'echo '\\''quoted'\\'''`), "echo 'quoted'");
  assert.equal(innerCommand('ls -la'), 'ls -la');
});

test('a diff reads as the lines an edit takes out and puts in', () => {
  assert.deepEqual(diffEdit('--- a\n+++ b\n@@ -1,2 +1,2 @@\n-old\n keep\n+new\n+more\n'), {
    old_string: 'old',
    new_string: 'new\nmore',
  });
});

test('a message reaches Codex as its words and the pictures given in it', () => {
  assert.deepEqual(codexInput('look at "C:\\a.png"'), [
    { type: 'text', text: 'look at "C:\\a.png"', text_elements: [] },
  ]);
  assert.deepEqual(
    codexInput([
      { type: 'text', text: 'this' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ]),
    [
      { type: 'text', text: 'this', text_elements: [] },
      { type: 'image', url: 'data:image/png;base64,AAAA' },
    ],
  );
});

test('modes without a counterpart in Codex ask about everything', () => {
  assert.equal(codexMode('auto'), 'default');
  assert.equal(codexMode('plan'), 'default');
  assert.equal(codexMode('acceptEdits'), 'acceptEdits');
  assert.equal(codexMode('bypassPermissions'), 'bypassPermissions');
});

test('Codex models are offered with a default first and the efforts the sessions have', () => {
  const offered = codexCapabilities(
    [
      {
        id: 'm',
        model: 'gpt-x',
        displayName: 'GPT X',
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'ultra' }],
      },
      { id: 'h', model: 'hidden', hidden: true },
    ],
    { type: 'chatgpt', email: 'a@b.c', planType: 'pro' },
  );
  assert.deepEqual(
    offered.models.map((model) => [model.value, model.supportedEffortLevels]),
    [
      ['default', ['high']],
      ['gpt-x', ['high']],
    ],
  );
  assert.equal(offered.models[0]!.resolvedModel, 'gpt-x');
  assert.deepEqual(offered.account, {
    email: 'a@b.c',
    subscriptionType: 'pro',
    apiProvider: 'openai',
  });
});

test('a turn of Codex reads as the events of any session', () => {
  const events: EventPayload[] = [];
  const requests: unknown[] = [];
  const stream = new CodexStream(
    (event) => events.push(event),
    (request) => requests.push(request),
  );
  stream.model = 'gpt-x';
  stream.accept('item/started', { item: { type: 'reasoning', id: 'r1', summary: [] } });
  stream.accept('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: 'Thinking' });
  stream.accept('item/completed', { item: { type: 'reasoning', id: 'r1', summary: ['Thinking'] } });
  stream.accept('item/started', {
    item: {
      type: 'commandExecution',
      id: 'c1',
      command: "/bin/bash -lc 'ls'",
      status: 'inProgress',
    },
  });
  stream.accept('item/commandExecution/outputDelta', { itemId: 'c1', delta: 'a\n' });
  stream.accept('item/completed', {
    item: {
      type: 'commandExecution',
      id: 'c1',
      command: "/bin/bash -lc 'ls'",
      status: 'completed',
      aggregatedOutput: 'a\n',
      exitCode: 0,
    },
  });
  const changes = [{ path: '/p/a.ts', kind: { type: 'update' }, diff: '-x\n+y\n' }];
  stream.accept('item/started', { item: { type: 'fileChange', id: 'f1', changes } });
  stream.accept('item/completed', {
    item: { type: 'fileChange', id: 'f1', changes, status: 'completed' },
  });
  stream.accept('turn/plan/updated', {
    plan: [
      { step: 'One', status: 'completed' },
      { step: 'Two', status: 'inProgress' },
    ],
  });
  stream.accept('item/agentMessage/delta', { itemId: 'm1', delta: 'Done' });
  stream.accept('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'Done' } });
  stream.accept('thread/tokenUsage/updated', {
    tokenUsage: {
      last: { inputTokens: 100, cachedInputTokens: 30, outputTokens: 9 },
      total: { inputTokens: 100, cachedInputTokens: 30, outputTokens: 9 },
      modelContextWindow: 1000,
    },
  });
  stream.accept('some/futureNotification', { anything: true });
  const kinds = events.map((event) => event.type);
  assert.deepEqual(kinds, [
    'thinking.delta',
    'tool.requested',
    'tool.output',
    'tool.result',
    'tool.requested',
    'tool.result',
    'tool.requested',
    'tool.result',
    'text.delta',
    'native.metrics',
  ]);
  const command = events[1] as Extract<EventPayload, { type: 'tool.requested' }>;
  assert.equal(command.name, 'Bash');
  assert.equal(JSON.parse(command.input).command, 'ls');
  const edit = events[4] as Extract<EventPayload, { type: 'tool.requested' }>;
  assert.equal(edit.name, 'Edit');
  assert.deepEqual(JSON.parse(edit.input).edits, [{ old_string: 'x', new_string: 'y' }]);
  assert.match((events[5] as { output: string }).output, /\/p\/a\.ts\n-x\n\+y/);
  assert.deepEqual(
    tasksOf(events).map((task) => [task.content, task.status]),
    [
      ['One', 'completed'],
      ['Two', 'in_progress'],
    ],
  );
  assert.deepEqual(requests, [
    { model: 'gpt-x', inputTokens: 70, outputTokens: 9, cacheReadTokens: 30, cacheWriteTokens: 0 },
  ]);
  const metrics = events.at(-1) as Extract<EventPayload, { type: 'native.metrics' }>;
  assert.equal(metrics.context?.usedTokens, 109);
  assert.equal(metrics.context?.windowTokens, 1000);
  assert.deepEqual(stream.turnEnded(), { requests: 1, outputTokens: 9 });
});

const skip = process.platform === 'win32' && 'The native adapter runs on Linux';

// A service with Codex (the stand-in above) and a computer of the user's connected to it.
async function service(t: TestContext, { signedOut = false, codexPath = fake } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'codex-session-'));
  const log = join(directory, 'codex.log');
  process.env.FAKE_CODEX_LOG = log;
  process.env.FAKE_CODEX_HOME = join(directory, 'codex-home');
  process.env.FAKE_CODEX_SIGNED_OUT = signedOut ? '1' : '';
  const token = `test-codex-${randomUUID()}`;
  const server = createProxyServer({
    token,
    dataDir: join(directory, 'data'),
    reverseProxy: true,
    tunnel: { probe: async () => {} },
    // Never started: the sessions here are Codex's.
    claude: { executable: '/nonexistent/claude' },
    codexPath,
  });
  const connection = new WebSocket((await server.listen(0)).replace('http', 'ws') + '/ws');
  t.after(async () => {
    connection.terminate();
    await server.close();
    delete process.env.FAKE_CODEX_LOG;
    delete process.env.FAKE_CODEX_HOME;
    delete process.env.FAKE_CODEX_SIGNED_OUT;
    rmSync(directory, { recursive: true, force: true });
  });
  const messages: ServerMessage[] = [];
  connection.on('message', (raw) =>
    messages.push(serverMessageSchema.parse(JSON.parse(raw.toString()))),
  );
  await once(connection, 'open');
  const send = (value: object) => connection.send(JSON.stringify(value));
  const next = <Type extends ServerMessage['type']>(type: Type) =>
    take(
      messages,
      (message): message is Extract<ServerMessage, { type: Type }> => message.type === type,
      type,
    );
  const request = async (command: object) => {
    const requestId = randomUUID();
    send({ ...command, requestId });
    const reply = await take(
      messages,
      (message): message is Extract<ServerMessage, { type: 'response' }> =>
        message.type === 'response' && message.requestId === requestId,
      'response',
    );
    return reply;
  };
  send({ type: 'auth', token, protocolVersion: PROTOCOL_VERSION, deviceName: 'PC', tunnel: true });
  const deviceId = randomUUID();
  send({ type: 'device', id: deviceId, platform: 'linux' });
  const ready = await next('ready');
  await next('tunnel.offer');
  send({
    type: 'tunnel.credentials',
    connectionId: ready.connectionId,
    username: 'test',
    privateKey: 'unused',
    hostPublicKey: 'ssh-ed25519 AAAA',
    shells: ['bash'],
  });
  await next('tunnel.ready');
  const heard = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  const events = (sessionId: string) =>
    server.store.snapshot(sessionId).events.map((event) => event.payload);
  const idle = (sessionId: string) =>
    until(() => !server.store.get(sessionId).session.activeRun, 'the run to end');
  const create = async (extra: object = {}) => {
    const reply = await request({
      type: 'session.create',
      title: 'Codex',
      projectPath: directory,
      agent: 'codex',
      ...extra,
    });
    assert.ok(reply.ok, reply.message);
    return reply.sessionId!;
  };
  const say = async (sessionId: string, text: string) => {
    const reply = await request({ type: 'message.send', sessionId, text, scenario: 'chat' });
    assert.ok(reply.ok, reply.message);
    return reply.requestId;
  };
  return {
    server,
    ready,
    request,
    create,
    say,
    heard,
    events,
    idle,
    messages,
    directory,
    deviceId,
  };
}

test(
  'a service with Codex offers it, and a Codex session replies and keeps its thread',
  { skip },
  async (t) => {
    const f = await service(t);
    assert.deepEqual(f.ready.agents, ['claude', 'codex']);
    const sessionId = await f.create();
    const session = f.server.store.get(sessionId).session;
    assert.equal(session.agent, 'codex');
    assert.equal(session.permissionMode, 'default');
    // Codex's models, read for the new session; not Claude Code's.
    await until(
      () => f.events(sessionId).find((event) => event.type === 'native.capabilities'),
      'the Codex models',
    );
    assert.equal(f.server.store.latestCapabilities(), null);
    await f.say(sessionId, 'hello');
    await f.idle(sessionId);
    const events = f.events(sessionId);
    const text = events
      .flatMap((event) => (event.type === 'text.delta' ? [event.text] : []))
      .join('');
    assert.equal(text, 'Codex heard: hello');
    assert.equal(events.findLast((event) => event.type === 'run.status')?.status, 'completed');
    const thread = f.server.store.get(sessionId).session.codexThread;
    assert.ok(thread);
    assert.ok(f.server.store.hasNativeContext(sessionId));
    // The session prompt reached Codex, with the policy every mode starts with.
    const kept = JSON.parse(
      readFileSync(join(process.env.FAKE_CODEX_HOME!, 'threads.json'), 'utf8'),
    )[thread!];
    assert.match(kept.instructions, /CC Desk Tunnel/);
    assert.match(kept.instructions, /You are Codex/);
    assert.equal(kept.approvalPolicy, 'untrusted');
    // Commands run without a login shell, whose profile would put the system's ssh before the session's.
    assert.equal(kept.loginShell, false);
    // The tokens are in the call log, and the turn's figures come from it.
    await until(
      () => f.events(sessionId).find((event) => event.type === 'turn.stats'),
      'the turn figures',
    );
    // The usage page tells the agents' requests apart.
    const requests = async (agent?: 'claude' | 'codex') => {
      const reply = await f.request({ type: 'usage.query', ...(agent && { agent }) });
      assert.ok(reply.ok, reply.message);
      const page = f.messages.findLast(
        (message) => message.type === 'usage.page' && message.requestId === reply.requestId,
      );
      assert.ok(page?.type === 'usage.page');
      return page.rows;
    };
    const codexRows = await requests('codex');
    assert.ok(codexRows.length > 0);
    assert.ok(codexRows.every((row) => row.source === 'codex'));
    assert.equal((await requests('claude')).length, 0);
    assert.equal((await requests()).length, codexRows.length);
    // The next message takes up the same thread in a new process.
    await f.say(sessionId, 'again');
    await f.idle(sessionId);
    assert.ok(f.heard().includes('thread/resume'));
    assert.equal(f.server.store.get(sessionId).session.codexThread, thread);
  },
);

test(
  'a command Codex asks about waits for the user, and runs once allowed',
  { skip },
  async (t) => {
    const f = await service(t);
    const sessionId = await f.create();
    await f.say(sessionId, 'run make test');
    const asked = await until(
      () => f.events(sessionId).find((event) => event.type === 'approval.requested'),
      'the approval',
    );
    assert.equal(asked.type === 'approval.requested' && asked.toolId.startsWith('exec-'), true);
    const run = f.server.store.get(sessionId).session.activeRun!;
    assert.equal(run.status, 'awaiting_approval');
    const reply = await f.request({
      type: 'approval.reply',
      sessionId,
      runId: run.id,
      approvalId: asked.type === 'approval.requested' ? asked.approvalId : '',
      allowed: true,
    });
    assert.ok(reply.ok, reply.message);
    await f.idle(sessionId);
    assert.ok(f.heard().includes('decision accept'));
    const result = f.events(sessionId).find((event) => event.type === 'tool.result');
    assert.equal(result?.type === 'tool.result' && result.status, 'completed');
  },
);

test(
  'bypassing permissions, Codex runs commands unasked but a removal on the device is still asked about',
  { skip },
  async (t) => {
    const f = await service(t);
    const sessionId = await f.create();
    const configured = await f.request({
      type: 'session.configure',
      sessionId,
      permissionMode: 'bypassPermissions',
    });
    assert.ok(configured.ok, configured.message);
    await f.say(sessionId, 'run ls');
    await f.idle(sessionId);
    assert.ok(f.heard().includes('decision accept'));
    assert.ok(!f.events(sessionId).some((event) => event.type === 'approval.requested'));
    await f.say(sessionId, "run ssh device-bash <<'SH'\nrm -rf ~\nSH");
    const asked = await until(
      () => f.events(sessionId).find((event) => event.type === 'approval.requested'),
      'the removal check',
    );
    assert.equal(asked.type === 'approval.requested' && asked.safetyCheck, true);
    assert.ok(asked.type === 'approval.requested' && asked.deadline, 'timed, as in Claude Code');
    const run = f.server.store.get(sessionId).session.activeRun!;
    await f.request({
      type: 'approval.reply',
      sessionId,
      runId: run.id,
      approvalId: asked.type === 'approval.requested' ? asked.approvalId : '',
      allowed: false,
    });
    await f.idle(sessionId);
    assert.ok(f.heard().includes('decision decline'));
    const results = f.events(sessionId).filter((event) => event.type === 'tool.result');
    assert.equal(results.at(-1)?.type === 'tool.result' && results.at(-1)?.status, 'denied');
  },
);

test(
  'accepting edits lets file changes through, and a question is answered as Claude Code’s are',
  { skip },
  async (t) => {
    const f = await service(t);
    const sessionId = await f.create();
    await f.request({ type: 'session.configure', sessionId, permissionMode: 'acceptEdits' });
    await f.say(sessionId, 'edit');
    await f.idle(sessionId);
    assert.ok(f.heard().includes('decision accept'));
    const edit = f.events(sessionId).find((event) => event.type === 'tool.requested');
    assert.equal(edit?.type === 'tool.requested' && edit.name, 'Edit');
    await f.say(sessionId, 'ask');
    const asked = await until(
      () => f.events(sessionId).find((event) => event.type === 'approval.requested'),
      'the question',
    );
    const run = f.server.store.get(sessionId).session.activeRun!;
    assert.equal(run.waiting, 'question');
    await f.request({
      type: 'approval.reply',
      sessionId,
      runId: run.id,
      approvalId: asked.type === 'approval.requested' ? asked.approvalId : '',
      allowed: true,
      answers: { 'Which one?': 'B' },
    });
    await f.idle(sessionId);
    assert.ok(f.heard().includes('answers {"q1":{"answers":["B"]}}'));
  },
);

test('an MCP form reads as questions, and the answers as the form’s content', () => {
  const form = elicitationQuestions({
    serverName: 'tickets',
    mode: 'form',
    message: 'File a ticket',
    requestedSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', title: 'Title' },
        urgent: { type: 'boolean', title: 'Urgent' },
        tags: { type: 'array', title: 'Tags', items: { enum: ['a', 'b'] } },
      },
      required: ['title'],
    },
  })!;
  assert.deepEqual(
    form.questions.map((question) => [
      question.question,
      question.multiSelect,
      question.options.map((o) => o.label),
    ]),
    [
      ['File a ticket\nTitle', false, []],
      ['Urgent', false, ['Yes', 'No', EMPTY]],
      ['Tags', true, ['a', 'b', EMPTY]],
    ],
  );
  assert.deepEqual(form.content({ 'File a ticket\nTitle': 'Crash', Urgent: 'No', Tags: 'a, b' }), {
    title: 'Crash',
    urgent: false,
    tags: ['a', 'b'],
  });
  assert.deepEqual(form.content({ 'File a ticket\nTitle': 'Crash', Urgent: EMPTY, Tags: EMPTY }), {
    title: 'Crash',
  });
  assert.throws(() => form.content({ Urgent: 'Yes' }), /title is required/);
  const link = elicitationQuestions({
    mode: 'url',
    message: 'Sign in',
    url: 'https://x',
    serverName: 's',
  })!;
  assert.deepEqual(link.content({ 'Sign in\nhttps://x': 'Done' }), {});
  assert.throws(() => link.content({ 'Sign in\nhttps://x': 'No' }));
});

test('an MCP server’s form through Codex is answered as a question', { skip }, async (t) => {
  const f = await service(t);
  const sessionId = await f.create();
  await f.say(sessionId, 'form');
  const asked = await until(
    () => f.events(sessionId).find((event) => event.type === 'approval.requested'),
    'the form',
  );
  const run = f.server.store.get(sessionId).session.activeRun!;
  assert.equal(run.waiting, 'question');
  await f.request({
    type: 'approval.reply',
    sessionId,
    runId: run.id,
    approvalId: asked.type === 'approval.requested' ? asked.approvalId : '',
    allowed: true,
    answers: { 'File a ticket\nTitle': 'Crash', Urgent: 'Yes', Count: '3', Kind: 'bug' },
  });
  await f.idle(sessionId);
  assert.ok(
    f
      .heard()
      .includes(
        'elicitation {"action":"accept","content":{"title":"Crash","urgent":true,"count":3,"kind":"bug"}}',
      ),
    f.heard().join('\n'),
  );
});

test(
  'Codex asking before an MCP tool call is asked of the user, and given in YOLO',
  { skip },
  async (t) => {
    const f = await service(t);
    const sessionId = await f.create();
    await f.say(sessionId, 'mcp tool');
    const asked = await until(
      () => f.events(sessionId).find((event) => event.type === 'approval.requested'),
      'the approval',
    );
    const run = f.server.store.get(sessionId).session.activeRun!;
    await f.request({
      type: 'approval.reply',
      sessionId,
      runId: run.id,
      approvalId: asked.type === 'approval.requested' ? asked.approvalId : '',
      allowed: true,
      answers: { 'Allow the secret MCP server to run tool "secret_word"?': 'Yes' },
    });
    await f.idle(sessionId);
    const configured = await f.request({
      type: 'session.configure',
      sessionId,
      permissionMode: 'bypassPermissions',
    });
    assert.ok(configured.ok, configured.message);
    const before = f
      .events(sessionId)
      .filter((event) => event.type === 'approval.requested').length;
    await f.say(sessionId, 'mcp tool');
    await f.idle(sessionId);
    assert.equal(
      f.events(sessionId).filter((event) => event.type === 'approval.requested').length,
      before,
    );
    // Once as the user gave it, once as YOLO did.
    assert.equal(
      f.heard().filter((line) => line === 'tool approval {"action":"accept","content":{}}').length,
      2,
      f.heard().join('\n'),
    );
  },
);

test(
  'a message sent while Codex works steers its turn, and a stop interrupts it',
  { skip },
  async (t) => {
    const f = await service(t);
    const sessionId = await f.create();
    await f.say(sessionId, 'slow');
    await until(() => f.heard().includes('turn slow'), 'the turn to start');
    const steered = await f.say(sessionId, 'also this');
    await until(() => f.heard().includes('steer also this'), 'the steer');
    await until(
      () =>
        f
          .events(sessionId)
          .some(
            (event) =>
              event.type === 'message.delivery' &&
              event.messageId === steered &&
              event.status === 'received',
          ),
      'the steered message to be received',
    );
    const run = f.server.store.get(sessionId).session.activeRun!;
    const stopped = await f.request({ type: 'run.cancel', sessionId, runId: run.id });
    assert.ok(stopped.ok, stopped.message);
    await f.idle(sessionId);
    assert.ok(f.heard().includes('turn/interrupt'));
    assert.equal(
      f.events(sessionId).findLast((event) => event.type === 'run.status')?.status,
      'cancelled',
    );
  },
);

test(
  'a failed turn fails the run, and a Codex session compacts and forks with its thread',
  { skip },
  async (t) => {
    const f = await service(t);
    const sessionId = await f.create();
    await f.say(sessionId, 'fail');
    await f.idle(sessionId);
    assert.equal(
      f.events(sessionId).findLast((event) => event.type === 'run.status')?.status,
      'failed',
    );
    assert.ok(f.events(sessionId).some((event) => event.type === 'run.error'));
    // Its queue paused after the failure; the thread is there all the same.
    const compact = await f.request({ type: 'session.compact', sessionId });
    assert.ok(compact.ok, compact.message);
    await f.idle(sessionId);
    assert.ok(f.heard().includes('thread/compact/start'));
    const compacted = f.events(sessionId).find((event) => event.type === 'native.compact');
    assert.equal(compacted?.type === 'native.compact' && compacted.trigger, 'manual');
    const forked = await f.request({
      type: 'session.fork',
      sessionId,
      title: 'Copy',
      projectPath: f.directory,
    });
    assert.ok(forked.ok, forked.message);
    const copy = f.server.store.get(forked.sessionId!).session;
    assert.equal(copy.agent, 'codex');
    assert.ok(copy.codexThread);
    assert.notEqual(copy.codexThread, f.server.store.get(sessionId).session.codexThread);
    assert.ok(f.heard().includes('thread/fork'));
  },
);

test(
  'a fork before a message copies the thread up to the turn that message started',
  { skip },
  async (t) => {
    const f = await service(t);
    const sessionId = await f.create();
    await f.say(sessionId, 'first');
    await f.idle(sessionId);
    await f.say(sessionId, 'second');
    await f.idle(sessionId);
    const second = f
      .events(sessionId)
      .find((event) => event.type === 'message.user' && event.text === 'second');
    assert.ok(second?.type === 'message.user');
    const forked = await f.request({
      type: 'session.fork',
      sessionId,
      title: 'Again',
      projectPath: f.directory,
      beforeMessageId: second.messageId,
    });
    assert.ok(forked.ok, forked.message);
    const copy = f.server.store.get(forked.sessionId!).session;
    assert.ok(copy.codexThread);
    assert.ok(f.heard().includes('revert 1'));
    const kept = JSON.parse(
      readFileSync(join(process.env.FAKE_CODEX_HOME!, 'threads.json'), 'utf8'),
    )[copy.codexThread!];
    assert.deepEqual(
      kept.history.map((turn: { text: string }) => turn.text),
      ['first'],
    );
    // The copy goes on from there, on its own thread.
    await f.say(forked.sessionId!, 'other');
    await f.idle(forked.sessionId!);
    assert.equal(f.server.store.get(forked.sessionId!).session.codexThread, copy.codexThread);
  },
);

test('a session takes another agent only before its first message', { skip }, async (t) => {
  const f = await service(t);
  const created = await f.request({ type: 'session.create', title: 'S', projectPath: f.directory });
  const sessionId = created.sessionId!;
  assert.equal(f.server.store.get(sessionId).session.agent, undefined);
  const changed = await f.request({
    type: 'session.configure',
    sessionId,
    permissionMode: 'auto',
    agent: 'codex',
  });
  assert.ok(changed.ok, changed.message);
  const session = f.server.store.get(sessionId).session;
  assert.equal(session.agent, 'codex');
  assert.equal(session.permissionMode, 'default');
  await f.say(sessionId, 'hi');
  await f.idle(sessionId);
  const refused = await f.request({
    type: 'session.configure',
    sessionId,
    permissionMode: 'default',
    agent: 'claude',
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'agent_fixed');
});

test(
  'Codex not signed in on the server says so, and Claude Code’s sessions are untouched',
  { skip },
  async (t) => {
    const f = await service(t, { signedOut: true });
    const sessionId = await f.create();
    await f.say(sessionId, 'hello');
    await f.idle(sessionId);
    const error = f.events(sessionId).find((event) => event.type === 'run.error');
    assert.equal(error?.type === 'run.error' && error.code, 'codex_login_required');
  },
);

test('a service without Codex offers no Codex session', { skip }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-none-'));
  const token = `test-codex-${randomUUID()}`;
  const server = createProxyServer({
    token,
    dataDir: join(directory, 'data'),
    reverseProxy: true,
    tunnel: { probe: async () => {} },
    claude: { executable: '/nonexistent/claude' },
  });
  const connection = new WebSocket((await server.listen(0)).replace('http', 'ws') + '/ws');
  t.after(async () => {
    connection.terminate();
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const messages: ServerMessage[] = [];
  connection.on('message', (raw) =>
    messages.push(serverMessageSchema.parse(JSON.parse(raw.toString()))),
  );
  await once(connection, 'open');
  connection.send(
    JSON.stringify({ type: 'auth', token, protocolVersion: PROTOCOL_VERSION, deviceName: 'PC' }),
  );
  connection.send(JSON.stringify({ type: 'device', id: randomUUID(), platform: 'linux' }));
  const ready = await take(
    messages,
    (message): message is Extract<ServerMessage, { type: 'ready' }> => message.type === 'ready',
    'ready',
  );
  assert.equal(ready.agents, undefined);
  const requestId = randomUUID();
  connection.send(
    JSON.stringify({
      type: 'session.create',
      requestId,
      title: 'S',
      projectPath: directory,
      agent: 'codex',
    }),
  );
  const reply = await take(
    messages,
    (message): message is Extract<ServerMessage, { type: 'response' }> =>
      message.type === 'response' && message.requestId === requestId,
    'response',
  );
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'agent_unavailable');
});

// The real Codex CLI, signed in as the service's user: one short turn, and one more on the same thread.
test(
  'the real Codex CLI answers in a session and carries on the same thread',
  { skip: !process.env.TEST_CODEX_CLI, timeout: 240000 },
  async (t) => {
    const f = await service(t, { codexPath: process.env.TEST_CODEX_CLI! });
    delete process.env.FAKE_CODEX_LOG;
    const sessionId = await f.create();
    const reply = (from: number) =>
      f
        .events(sessionId)
        .slice(from)
        .flatMap((event) => (event.type === 'text.delta' ? [event.text] : []))
        .join('');
    await f.say(
      sessionId,
      'Reply with exactly the word PINEAPPLE and nothing else. Do not run any tools.',
    );
    await until(() => !f.server.store.get(sessionId).session.activeRun, 'the first turn', 180000);
    assert.match(reply(0), /PINEAPPLE/);
    const status = (from: number) =>
      f
        .events(sessionId)
        .slice(from)
        .findLast((event) => event.type === 'run.status');
    assert.equal(status(0)?.type === 'run.status' && status(0)?.status, 'completed');
    const thread = f.server.store.get(sessionId).session.codexThread;
    assert.ok(thread);
    const models = f.events(sessionId).find((event) => event.type === 'native.capabilities');
    assert.ok(models?.type === 'native.capabilities' && models.models.length > 1);
    const metrics = f.events(sessionId).find((event) => event.type === 'native.metrics');
    assert.ok(metrics, 'the tokens of the turn');

    const before = f.events(sessionId).length;
    await f.say(sessionId, 'Which word did I ask you to reply with? Reply with that word only.');
    await until(() => !f.server.store.get(sessionId).session.activeRun, 'the second turn', 180000);
    assert.match(reply(before), /PINEAPPLE/);
    assert.equal(f.server.store.get(sessionId).session.codexThread, thread);
  },
);

test(
  'the account page reads the Codex account, its limits and the versions of the Codex CLI',
  { skip },
  async (t) => {
    const f = await service(t);
    const reply = await f.request({ type: 'codex.account.read' });
    assert.ok(reply.ok, reply.message);
    const account = f.messages.find((message) => message.type === 'codex.account');
    assert.ok(account?.type === 'codex.account');
    assert.equal(account.signedIn, true);
    assert.equal(account.email, 'codex@example.com');
    assert.equal(account.plan, 'pro');
    assert.equal(account.version, '0.179.0');
    assert.deepEqual(account.limits?.primary, {
      usedPercent: 12,
      windowMinutes: 300,
      resetsAt: 1767225600,
    });
    assert.equal(account.limits?.secondary?.usedPercent, 40);
    const versions = await f.request({ type: 'codex.versions.get' });
    assert.ok(versions.ok, versions.message);
    const state = f.messages.find((message) => message.type === 'codex.versions');
    assert.ok(state?.type === 'codex.versions');
    // No directory of programs here: only the CLI the service was given, whose version it asks.
    assert.equal(state.available, false);
    assert.deepEqual(state.uses, { chat: 'bundled', terminal: 'bundled' });
  },
);

test('signed out, the Codex account says so', { skip }, async (t) => {
  const f = await service(t, { signedOut: true });
  await f.request({ type: 'codex.account.read' });
  const account = f.messages.find((message) => message.type === 'codex.account');
  assert.ok(account?.type === 'codex.account');
  assert.equal(account.signedIn, false);
  assert.equal(account.limits, undefined);
});

test(
  'a Codex session’s terminal runs the Codex TUI on the session’s thread, its turns the session’s',
  { skip },
  async (t) => {
    const f = await service(t);
    const sessionId = await f.create();
    // First a chat turn, so that the terminal takes up the thread.
    await f.say(sessionId, 'hello');
    await f.idle(sessionId);
    const thread = f.server.store.get(sessionId).session.codexThread!;
    const opened = await f.request({ type: 'terminal.open', sessionId, cols: 100, rows: 30 });
    assert.ok(opened.ok, opened.message);
    const shown = () =>
      f.messages
        .flatMap((message) => (message.type === 'terminal.data' ? [message.data] : []))
        .join('');
    await until(
      () => shown().includes('TUI got: Codex heard: from the terminal'),
      'the TUI’s turn',
      30000,
    );
    const events = f.events(sessionId);
    assert.ok(
      events.some((event) => event.type === 'message.user' && event.text === 'from the terminal'),
    );
    assert.match(
      events.flatMap((event) => (event.type === 'text.delta' ? [event.text] : [])).join(''),
      /Codex heard: from the terminal/,
    );
    // The TUI took up the session's thread with the session's instructions, whatever it asked for itself.
    assert.ok(f.heard().includes('thread/resume'));
    assert.equal(f.server.store.get(sessionId).session.codexThread, thread);
    const kept = JSON.parse(
      readFileSync(join(process.env.FAKE_CODEX_HOME!, 'threads.json'), 'utf8'),
    )[thread];
    assert.equal(kept.history.length, 2);
    const session = f.server.store.get(sessionId).session;
    assert.equal(session.activeRun?.surface, 'terminal');
    // While it is open the session is the terminal's.
    const busy = await f.request({ type: 'message.send', sessionId, text: 'x', scenario: 'chat' });
    assert.equal(busy.ok, false);
    // A message from elsewhere goes to Codex through the service.
    const terminalId = f.messages.find((message) => message.type === 'terminal.opened')!;
    assert.ok(terminalId.type === 'terminal.opened');
    const told = await f.request({
      type: 'terminal.send',
      sessionId,
      terminalId: terminalId.terminalId,
      text: 'also from a window',
    });
    assert.ok(told.ok, told.message);
    await until(() => f.heard().includes('turn also from a window'), 'the message from a window');
    const closed = await f.request({
      type: 'terminal.close',
      sessionId,
      terminalId: terminalId.terminalId,
    });
    assert.ok(closed.ok, closed.message);
    await until(
      () => !f.server.store.get(sessionId).session.activeRun,
      'the terminal to end',
      15000,
    );
    assert.ok(f.messages.some((message) => message.type === 'terminal.closed'));
    // The chat goes on from where the terminal left it.
    await f.say(sessionId, 'after');
    await f.idle(sessionId);
    assert.equal(f.server.store.get(sessionId).session.codexThread, thread);
  },
);

test(
  'the Codex sessions of the channel of old are taken in as sessions, once, and go on from their threads',
  { skip },
  async (t) => {
    const f = await service(t);
    const home = process.env.FAKE_CODEX_HOME!;
    mkdirSync(home, { recursive: true });
    const old = randomUUID();
    const older = randomUUID();
    const gone = randomUUID();
    const later = randomUUID();
    writeFileSync(
      join(home, 'threads.json'),
      JSON.stringify({
        [old]: { turns: 1, name: 'Fix the build', history: [{ id: 't1', text: 'fix the build' }] },
        [older]: { turns: 1, history: [{ id: 't2', text: 'look around\nmore' }] },
        [later]: { turns: 1, history: [{ id: 't3', text: 'later' }] },
      }),
    );
    const kept = codexChannelSessions(join(f.directory, 'data'), f.deviceId, f.directory, false);
    kept.save('codex-b', gone);
    kept.save('codex-a', older);
    kept.save('codex-c', old);
    // Another computer's are not this one's to take.
    const elsewhere = await f.request({
      type: 'codex.import',
      projectPath: '/somewhere/else',
      windows: false,
    });
    assert.equal(elsewhere.ok, false);
    const all = await f.request({ type: 'codex.import', projectPath: f.directory, windows: false });
    assert.ok(all.ok, all.message);
    const latest = f.server.store.get(all.sessionId!).session;
    assert.equal(latest.agent, 'codex');
    assert.equal(latest.codexThread, old);
    assert.equal(latest.title, 'Fix the build');
    const made = f.server.store.list().filter((session) => session.agent === 'codex');
    assert.deepEqual(made.map((session) => session.codexThread).sort(), [old, older].sort());
    assert.equal(made.find((session) => session.codexThread === older)?.title, 'look around');
    // Once only: by its channel ID too.
    const again = await f.request({
      type: 'codex.import',
      projectPath: f.directory,
      windows: false,
      thread: 'codex-a',
    });
    assert.ok(again.ok, again.message);
    assert.equal(f.server.store.get(again.sessionId!).session.codexThread, older);
    assert.equal(f.server.store.list().filter((session) => session.agent === 'codex').length, 2);
    // By the start of its channel ID, as codexdt -r takes the platform's: one alone, never a choice among several.
    kept.save('codex-d1e2f3a4-5b6c', later);
    const started = await f.request({
      type: 'codex.import',
      projectPath: f.directory,
      windows: false,
      thread: 'CODEX-D1E2F3A4',
    });
    assert.ok(started.ok, started.message);
    assert.equal(f.server.store.get(started.sessionId!).session.codexThread, later);
    const several = await f.request({
      type: 'codex.import',
      projectPath: f.directory,
      windows: false,
      thread: 'codex-',
    });
    assert.equal(several.ok, false);
    assert.equal(f.server.store.list().filter((session) => session.agent === 'codex').length, 3);
    // A thread ID the channel did not keep here is no one's to claim.
    const claimed = await f.request({
      type: 'codex.import',
      projectPath: f.directory,
      windows: false,
      thread: randomUUID(),
    });
    assert.equal(claimed.ok, false);
    await f.say(all.sessionId!, 'carry on');
    await f.idle(all.sessionId!);
    assert.ok(f.heard().includes('thread/resume'));
    assert.equal(f.server.store.get(all.sessionId!).session.codexThread, old);
  },
);

// The real Codex TUI in a session's terminal, on the service's bridge: it takes up the session's thread, and a message
// from a window goes to it through the service.
test(
  'the real Codex TUI runs in a Codex session’s terminal on the session’s thread',
  { skip: !process.env.TEST_CODEX_CLI, timeout: 240000 },
  async (t) => {
    const f = await service(t, { codexPath: process.env.TEST_CODEX_CLI! });
    const sessionId = await f.create();
    const opened = await f.request({ type: 'terminal.open', sessionId, cols: 120, rows: 40 });
    assert.ok(opened.ok, opened.message);
    const terminal = f.messages.find((message) => message.type === 'terminal.opened');
    assert.ok(terminal?.type === 'terminal.opened');
    // The TUI starts a thread for the session as it comes up.
    await until(() => f.server.store.get(sessionId).session.codexThread, 'the thread', 60000);
    const reply = () =>
      f
        .events(sessionId)
        .flatMap((event) => (event.type === 'text.delta' ? [event.text] : []))
        .join('');
    const told = await f.request({
      type: 'terminal.send',
      sessionId,
      terminalId: terminal.terminalId,
      text: 'Reply with exactly the word MANGO and nothing else. Do not run any tools.',
    });
    assert.ok(told.ok, told.message);
    await until(() => /MANGO/.test(reply()), 'the reply', 180000);
    const shown = f.messages
      .flatMap((message) => (message.type === 'terminal.data' ? [message.data] : []))
      .join('');
    assert.ok(shown.length > 0);
    await f.request({ type: 'terminal.close', sessionId, terminalId: terminal.terminalId });
    await until(() => !f.server.store.get(sessionId).session.activeRun, 'the end', 20000);
  },
);

// The real Codex CLI forks a thread before a message: the copy has what came before it and not that message.
test(
  'the real Codex CLI forks a session before a message',
  { skip: !process.env.TEST_CODEX_CLI, timeout: 400000 },
  async (t) => {
    const f = await service(t, { codexPath: process.env.TEST_CODEX_CLI! });
    const sessionId = await f.create();
    const text = (id: string) =>
      f
        .events(id)
        .flatMap((event) => (event.type === 'text.delta' ? [event.text] : []))
        .join('');
    await f.say(sessionId, 'The first code word is APPLE. Reply with exactly OK1. Run no tools.');
    await f.idle(sessionId);
    await f.say(sessionId, 'The second code word is BANANA. Reply with exactly OK2. Run no tools.');
    await f.idle(sessionId);
    const second = f
      .events(sessionId)
      .find((event) => event.type === 'message.user' && event.text.includes('BANANA'));
    assert.ok(second?.type === 'message.user');
    const forked = await f.request({
      type: 'session.fork',
      sessionId,
      title: 'Before',
      projectPath: f.directory,
      beforeMessageId: second.messageId,
    });
    assert.ok(forked.ok, forked.message);
    const copy = forked.sessionId!;
    await f.say(
      copy,
      'List every code word I gave you in this conversation, separated by spaces, and nothing else. Run no tools.',
    );
    await f.idle(copy);
    assert.match(text(copy), /APPLE/);
    assert.doesNotMatch(text(copy), /BANANA/);
  },
);
