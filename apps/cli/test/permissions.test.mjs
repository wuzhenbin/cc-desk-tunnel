import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentOption, configureSession } from '../src/permissions.mjs';
import { ccdtProcess } from './fixtures/ccdt.mjs';

test('both skip-permissions flags parse, appear in help, and reject conflicting modes before connecting', async (t) => {
  const ccdt = ccdtProcess(t);
  for (const flag of ['--yolo', '--dangerously-skip-permissions']) {
    const help = await ccdt([flag, '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stderr, /--yolo/);
    assert.match(help.stderr, /--dangerously-skip-permissions/);
    const conflict = await ccdt([flag, '--permission-mode', 'plan']);
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /conflicts with --permission-mode plan/);
  }
});

test('terminal session configuration preserves model and effort, and defaults leave permissions alone', async () => {
  const requests = [];
  const service = { request: async (request) => requests.push(request) };
  const session = { id: 's', permissionMode: 'default' };
  await configureSession(service, session, {});
  assert.equal(requests.length, 0);
  await configureSession(service, session, { yolo: true, model: 'opus', effort: 'high' });
  assert.deepEqual(requests, [
    {
      type: 'session.configure',
      sessionId: 's',
      permissionMode: 'bypassPermissions',
      model: 'opus',
      effort: 'high',
    },
  ]);
});

test('--agent takes claude or codex, and anything else is refused before connecting', async (t) => {
  assert.equal(agentOption({}), undefined);
  assert.equal(agentOption({ agent: 'claude' }), undefined);
  assert.equal(agentOption({ agent: 'codex' }), 'codex');
  assert.throws(() => agentOption({ agent: 'gpt' }), /--agent takes claude or codex/);
  const ccdt = ccdtProcess(t);
  const wrong = await ccdt(['-p', 'hi', '--agent', 'gpt']);
  assert.equal(wrong.status, 2);
  assert.match(wrong.stderr, /--agent takes claude or codex, not gpt/);
});

test('a Codex session of the channel of old is taken in only where the service has Codex sessions', async () => {
  const { importedCodex } = await import('../src/agent.mjs');
  const asked = [];
  const session = { id: 'made' };
  const service = (agents, answer) => ({
    agents,
    sessions: new Map([['made', session]]),
    request: async (command) => (asked.push(command), answer()),
  });
  assert.equal(
    await importedCodex(
      service(['claude'], () => ({})),
      '/w',
    ),
    undefined,
  );
  assert.equal(asked.length, 0);
  assert.equal(
    await importedCodex(
      service(['claude', 'codex'], () => ({ sessionId: 'made' })),
      '/w',
      'codex-1',
    ),
    session,
  );
  assert.deepEqual(asked[0], {
    type: 'codex.import',
    projectPath: '/w',
    windows: process.platform === 'win32',
    thread: 'codex-1',
  });
  const none = service(['codex'], () => Promise.reject(new Error('none')));
  assert.equal(await importedCodex(none, '/w'), undefined);
  assert.equal(asked.at(-1).thread, undefined);
});
