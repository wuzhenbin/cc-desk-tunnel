import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { executorGuard } from '../src/codex-guard.mjs';
import { carriesPath } from '../../server/src/codex-native.ts';
import { codexGateway } from '../../server/src/codex.ts';

// Shapes as Codex 0.179's app-server sends them to a remote exec-server.
const project = join(tmpdir(), 'codexdt-guard-project');
const url = (path) => pathToFileURL(path).href;
const readOnly = {
  permissions: {
    type: 'managed',
    file_system: {
      type: 'restricted',
      entries: [{ path: { type: 'special', value: { kind: 'root' } }, access: 'read' }],
    },
    network: 'restricted',
  },
  windowsSandboxLevel: 'disabled',
};
const projectWrite = {
  ...readOnly,
  permissions: {
    ...readOnly.permissions,
    file_system: {
      type: 'restricted',
      entries: [
        ...readOnly.permissions.file_system.entries,
        { path: { type: 'path', path: url(project) }, access: 'write' },
      ],
    },
  },
};
const start = (sandbox, call = 'exec-1', command = 'echo hi > out.txt') =>
  JSON.stringify({
    id: 35,
    method: 'process/start',
    params: {
      metadata: { threadId: 'T', toolCallId: call },
      argv: ['/bin/zsh', '-lc', command],
      sandbox,
    },
  });
const write = (path, sandbox = projectWrite) =>
  JSON.stringify({
    id: 39,
    method: 'fs/writeFile',
    params: { path: url(path), dataBase64: 'eAo=', sandbox },
  });

function guard(options = {}) {
  const asked = [];
  const g = executorGuard({
    yolo: false,
    cwd: project,
    windows: false,
    ask: async (thread, message) => (asked.push({ thread, message }), options.answer ?? false),
    ...options,
  });
  return Object.assign(g, { asked });
}

test('YOLO passes every request on', async () => {
  const g = guard({ yolo: true });
  assert.equal(await g.check(start(null)), undefined);
  assert.equal(g.asked.length, 0);
});

test('reads and sandboxed commands pass; an unapproved command without a sandbox is refused', async () => {
  const g = guard();
  assert.equal(
    await g.check(
      JSON.stringify({
        id: 2,
        method: 'fs/getMetadata',
        params: { path: url(project), sandbox: null },
      }),
    ),
    undefined,
  );
  assert.equal(await g.check(start(readOnly)), undefined);
  assert.deepEqual(await g.check(start(null)), { ids: [35] });
  assert.equal(g.asked.length, 1);
  assert.equal(g.asked[0].thread, 'T');
});

test('a read-only sandbox is no sandbox on Windows, so the user is asked', async () => {
  const g = guard({ windows: true, answer: true });
  assert.equal(await g.check(start(readOnly)), undefined);
  assert.equal(g.asked.length, 1);
});

test('a command the user approved in the local TUI runs, and only that one', async () => {
  const g = guard();
  g.fromHost({
    id: 0,
    method: 'item/commandExecution/requestApproval',
    params: { itemId: 'exec-1', command: "/bin/zsh -lc 'x'" },
  });
  g.fromUi({ id: 0, result: { decision: 'accept' } });
  assert.equal(await g.check(start(null, 'exec-1')), undefined);
  assert.deepEqual(await g.check(start(null, 'exec-2', 'rm -rf /')), { ids: [35] });
  // Declined: nothing is approved.
  g.fromHost({
    id: 1,
    method: 'item/commandExecution/requestApproval',
    params: { itemId: 'exec-3' },
  });
  g.fromUi({ id: 1, result: { decision: 'decline' } });
  assert.deepEqual(await g.check(start(null, 'exec-3')), { ids: [35] });
});

test('approved for the session, the same command runs again', async () => {
  const g = guard();
  g.fromHost({
    id: 0,
    method: 'item/commandExecution/requestApproval',
    params: { itemId: 'exec-1', command: "/bin/zsh -lc 'npm test'" },
  });
  g.fromUi({ id: 0, result: { decision: 'acceptForSession' } });
  assert.equal(await g.check(start(null, 'exec-9', 'npm test')), undefined);
  assert.deepEqual(await g.check(start(null, 'exec-10', 'curl evil')), { ids: [35] });
});

test('a write needs an approved file change and stays in the project', async () => {
  const g = guard();
  assert.deepEqual(await g.check(write(join(project, 'b.txt'))), { ids: [39] });
  g.fromHost({ id: 0, method: 'item/fileChange/requestApproval', params: { itemId: 'exec-5' } });
  g.fromUi({ id: 0, result: { decision: 'accept' } });
  assert.equal(await g.check(write(join(project, 'b.txt'))), undefined);
  assert.deepEqual(await g.check(write('/etc/passwd')), { ids: [39] });
  g.fromHost({ method: 'item/completed', params: { item: { id: 'exec-5' } } });
  assert.deepEqual(await g.check(write(join(project, 'b.txt'))), { ids: [39] });
});

test('full access counts when the user chose it, not when the server says so', async () => {
  const g = guard();
  g.fromHost({
    method: 'thread/settings/updated',
    params: { threadId: 'T', threadSettings: { sandboxPolicy: { type: 'dangerFullAccess' } } },
  });
  assert.deepEqual(await g.check(start(null)), { ids: [35] });
  g.fromUi({
    id: 7,
    method: 'thread/settings/update',
    params: { threadId: 'T', sandboxPolicy: { type: 'dangerFullAccess' } },
  });
  assert.equal(await g.check(start(null)), undefined);
});

test('a batch or a binary frame is checked as well', async () => {
  const g = guard();
  const batch = Buffer.from(`[${start(readOnly)},${start(null, 'exec-2')}]`);
  assert.deepEqual(await g.check(batch), { ids: [35, 35] });
});

test('an attachment that names a file on either system is told apart', () => {
  for (const path of [
    '/etc/passwd',
    'C:\\Users\\x',
    'C:/x',
    '~/.ssh/id',
    'file:///x',
    '\\\\host\\share',
  ])
    assert.equal(carriesPath({ nested: [{ path }] }), true, path);
  assert.equal(carriesPath({ url: 'https://github.com/x/y/pull/1', n: 3 }), false);
});

test(
  'closing the gateway stops its sessions and waits for their processes',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'codexdt-close-'));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 6 }));
    mkdirSync(join(root, 'bin'));
    const executable = join(root, 'bin', 'codex');
    writeFileSync(executable, '#!/bin/sh\nexec sleep 30\n');
    chmodSync(executable, 0o755);
    const gateway = codexGateway(root, executable, 2);
    const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send() {} });
    gateway(socket, 'dev', { action: 'open', cwd: '/p', windows: false });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const running = () => execFileSync('pgrep', ['-f', 'sleep 30'], { encoding: 'utf8' }).trim();
    const before = running();
    assert.ok(before, 'the session process runs');
    const began = Date.now();
    await gateway.close();
    assert.ok(Date.now() - began < 5000);
    let after = '';
    try {
      after = running();
    } catch {}
    for (const pid of before.split('\n'))
      assert.ok(!after.split('\n').includes(pid), 'it has exited');
    // Its place is free again.
    const sent = [];
    socket.send = (text) => sent.push(JSON.parse(text));
    gateway(
      Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send: socket.send }),
      'dev',
      {
        action: 'open',
        cwd: '/p',
        windows: false,
      },
    );
    await gateway.close();
    assert.ok(!sent.some((m) => m.action === 'error'));
  },
);
