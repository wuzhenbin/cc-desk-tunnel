import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configureSession } from '../src/permissions.mjs';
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
