import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { codexPrompt, serveCodexAcp } from '../src/codex-acp.mjs';
import { firstWord } from '../src/codex.mjs';

// A connection to the service whose Codex the test plays: `opens` records each `open`, `prompts` each prompt.
function service(script) {
  const links = [];
  const connect = async () => {
    const link = new EventEmitter();
    link.codex = 1;
    link.sent = [];
    link.closed = false;
    link.say = (m) => setImmediate(() => link.emit('message', { type: 'codex', ...m }));
    link.send = (frame) => {
      link.sent.push(frame);
      script(link, frame);
    };
    link.close = async () => {
      link.closed = true;
      link.emit('end');
    };
    links.push(link);
    return link;
  };
  return { links, connect };
}

function client(context) {
  const input = new PassThrough();
  const output = new PassThrough();
  const done = serveCodexAcp(context, { input, output });
  const waiting = new Map();
  const updates = [];
  const requests = [];
  let next = 1;
  let onRequest = () => {};
  createInterface({ input: output }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.method === 'session/update') updates.push(m.params.update);
    else if (m.method) {
      requests.push(m);
      onRequest(m);
    } else waiting.get(m.id)?.(m);
  });
  const send = (m) => input.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const call = (method, params) =>
    new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      send({ id, method, params });
    });
  return {
    call,
    send,
    updates,
    requests,
    answering: (f) => (onRequest = f),
    end: async () => {
      input.end();
      return await done;
    },
  };
}

const cwd = process.platform === 'win32' ? 'C:\\work' : '/work';

test('codexdt acp is its own command, not a task for Codex', () => {
  assert.equal(firstWord(['--server', 'acp', 'acp']), 'acp');
  assert.equal(firstWord(['-p', 'acp']), undefined);
});

test('prompts become one text, attached files quoted', () => {
  assert.equal(
    codexPrompt([
      { type: 'text', text: 'fix it' },
      { type: 'resource', resource: { uri: 'file:///a.js', text: 'x()' } },
      { type: 'resource_link', uri: 'file:///b.js', name: 'b.js' },
    ]),
    'fix it\n<context ref="file:///a.js">\nx()\n</context>\n@file:///b.js',
  );
  assert.throws(() => codexPrompt([{ type: 'image', data: '', mimeType: 'image/png' }]));
  assert.throws(() => codexPrompt([{ type: 'text', text: '  ' }]));
});

test('a session: commands asked about, run here, answered; modes; cancel and continue', async () => {
  const ran = [];
  const { links, connect } = service((link, frame) => {
    if (frame.action === 'open') link.say({ action: 'ready', id: frame.resume ?? 'codex-1' });
    if (frame.action === 'prompt' && frame.text === 'hang') return;
    if (frame.action === 'prompt') {
      link.say({ action: 'progress', text: 'looking' });
      link.say({ action: 'command', id: 'c1', command: 'ls' });
    }
    if (frame.action === 'result') link.say({ action: 'done', text: `got ${frame.success}` });
  });
  const acp = client({
    connect,
    yolo: false,
    version: '9',
    run: async (command) => (ran.push(command), { success: true, text: 'a.txt' }),
  });

  const init = await acp.call('initialize', { protocolVersion: 1 });
  assert.equal(init.result.agentInfo.name, 'codexdt');
  assert.equal(init.result.agentCapabilities.promptCapabilities.image, false);

  const made = await acp.call('session/new', { cwd, mcpServers: [] });
  assert.equal(made.result.sessionId, 'codex-1');
  assert.equal(made.result.modes.currentModeId, 'default');
  assert.equal(links[0].sent[0].cwd, cwd);
  const sessionId = 'codex-1';

  // Rejected: Codex is told no, nothing runs.
  acp.answering((m) =>
    acp.send({ id: m.id, result: { outcome: { outcome: 'selected', optionId: 'reject' } } }),
  );
  let reply = await acp.call('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'list' }],
  });
  assert.equal(reply.result.stopReason, 'end_turn');
  assert.deepEqual(ran, []);
  assert.equal(links[0].sent.at(-1).success, false);
  assert.equal(acp.requests[0].method, 'session/request_permission');
  assert.equal(acp.requests[0].params.toolCall.kind, 'execute');
  assert.ok(
    acp.updates.some(
      (u) => u.sessionUpdate === 'agent_message_chunk' && u.content.text === 'got false',
    ),
  );

  // Allowed for the session: it runs, and the mode changes.
  acp.answering((m) =>
    acp.send({ id: m.id, result: { outcome: { outcome: 'selected', optionId: 'always' } } }),
  );
  reply = await acp.call('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'again' }],
  });
  assert.equal(reply.result.stopReason, 'end_turn');
  assert.deepEqual(ran, ['ls']);
  assert.ok(acp.updates.some((u) => u.sessionUpdate === 'current_mode_update'));
  assert.ok(
    acp.updates.some((u) => u.sessionUpdate === 'tool_call_update' && u.status === 'completed'),
  );

  // Already YOLO: no more asking.
  const asked = acp.requests.length;
  reply = await acp.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'more' }] });
  assert.equal(acp.requests.length, asked);
  assert.deepEqual(ran, ['ls', 'ls']);

  // Cancelled: the connection is let go of, and the next prompt continues the same session.
  const hanging = acp.call('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'hang' }],
  });
  await new Promise((r) => setTimeout(r, 20));
  const busy = await acp.call('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'x' }],
  });
  assert.ok(busy.error);
  acp.send({ method: 'session/cancel', params: { sessionId } });
  assert.equal((await hanging).result.stopReason, 'cancelled');
  assert.ok(links[0].closed);
  reply = await acp.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'on' }] });
  assert.equal(reply.result.stopReason, 'end_turn');
  assert.equal(links[1].sent[0].resume, 'codex-1');

  assert.ok((await acp.call('session/set_mode', { sessionId, modeId: 'plan' })).error);
  assert.ok((await acp.call('session/set_mode', { sessionId, modeId: 'default' })).result);
  assert.ok((await acp.call('session/unknown', {})).error);
  assert.equal(await acp.end(), 0);
  assert.ok(links[1].closed);
});

test('a session loaded by ID; errors from the service fail the prompt', async () => {
  const { connect } = service((link, frame) => {
    if (frame.action === 'open')
      link.say(
        frame.resume === 'codex-nope'
          ? { action: 'error', message: 'no match' }
          : { action: 'ready', id: frame.resume },
      );
    if (frame.action === 'prompt') link.say({ action: 'error', message: 'login expired' });
  });
  const acp = client({ connect, yolo: true, version: '9' });
  await acp.call('initialize', { protocolVersion: 1 });
  const missing = await acp.call('session/load', { sessionId: 'codex-nope', cwd, mcpServers: [] });
  assert.match(missing.error.message, /no match/);
  const loaded = await acp.call('session/load', { sessionId: 'codex-2', cwd, mcpServers: [] });
  assert.equal(loaded.result.modes.currentModeId, 'bypassPermissions');
  const failed = await acp.call('session/prompt', {
    sessionId: 'codex-2',
    prompt: [{ type: 'text', text: 'go' }],
  });
  assert.match(failed.error.message, /login expired/);
  assert.ok((await acp.call('session/new', { cwd: 'relative', mcpServers: [] })).error);
  await acp.end();
});
