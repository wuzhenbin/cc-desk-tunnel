import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { firstWord } from '../src/codex.mjs';
import { prependPath, safeId } from '../src/codex-native.mjs';
import { execute } from '../src/codex-shell.mjs';
import { codexGateway, sessions } from '../../server/src/codex.ts';
import { terminalCwd } from '../../server/src/codex-native.ts';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'codexdt-fixes-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 6 }));
  return root;
}

test('prepending to PATH keeps the spelling Windows gives it', () => {
  const env = { Path: 'C:\\Windows\\System32', Other: 'x' };
  prependPath(env, 'C:\\tools');
  assert.deepEqual(Object.keys(env).sort(), ['Other', 'Path']);
  assert.equal(env.Path, 'C:\\tools' + delimiter + 'C:\\Windows\\System32');
  const bare = {};
  prependPath(bare, '/opt/bin');
  assert.equal(bare.PATH, '/opt/bin');
});

test('ccdt subcommands are found after options, but not inside a -p task', () => {
  assert.equal(firstWord(['upgrade']), 'upgrade');
  assert.equal(firstWord(['--server', 'mac', 'login']), 'login');
  assert.equal(firstWord(['-m', 'gpt', '--yolo', 'devices']), 'devices');
  assert.equal(firstWord(['-p', 'upgrade', 'the', 'deps']), undefined);
  assert.equal(firstWord(['--', 'upgrade']), undefined);
  assert.equal(firstWord(['--native']), undefined);
});

test('session IDs printed to the terminal carry no escape sequences', () => {
  assert.equal(safeId('codex-1a2b\x1b]0;pwned\x07'), 'codex-1a2b0pwned');
});

test('-c in full-screen mode continues the latest full-screen session', (t) => {
  const root = temporary(t);
  const native = sessions(root, 'dev', '/p', false);
  const hosted = sessions(root, 'dev', '/p', false, true);
  hosted.save('codex-hosted', '00000000-0000-0000-0000-000000000001', true);
  native.save('codex-native', '00000000-0000-0000-0000-000000000002', false);
  assert.equal(hosted.select('latest').id, 'codex-hosted');
  assert.equal(native.select('latest').id, 'codex-native');
});

test(
  'a native command keeps its exit code and its output',
  { skip: process.platform === 'win32' && !process.env.CCDT_PWSH_TEST },
  async () => {
    const command =
      process.platform === 'win32' ? 'cmd.exe /d /c "echo 中文 & exit 3"' : 'echo 中文; exit 3';
    const result = await execute(command, new AbortController().signal);
    assert.equal(result.success, false);
    assert.match(result.text, /^Exit code: 3\n/);
    assert.match(result.text, /中文/);
  },
);

function fakeSocket() {
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    sent: [],
    send(text) {
      socket.sent.push(JSON.parse(text));
    },
  });
  return socket;
}

test('a session that failed frees its place and its socket', async (t) => {
  const root = temporary(t);
  const gateway = codexGateway(root, join(root, 'no-such-codex'), 1);
  const socket = fakeSocket();
  const open = { action: 'open', cwd: '/p', windows: false };
  gateway(socket, 'dev', open);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(socket.sent.at(-1)?.action, 'error');
  assert.doesNotMatch(socket.sent.at(-1).message, /并发上限/);
  // The same socket opens again, and the limit of one is free again.
  const before = socket.sent.length;
  gateway(socket, 'dev', open);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(socket.sent.length > before, 'the second open was answered');
  assert.doesNotMatch(socket.sent.at(-1).message ?? '', /并发上限/);
  socket.emit('close');
});

test('the server TUI shows the client directory in a form its own path rules accept', () => {
  const empty = '/srv/codex/empty';
  const shown = (cwd, windows, serverWindows) =>
    terminalCwd({ cwd, windows }, empty, serverWindows);
  assert.equal(shown('C:\\Users\\me\\project', true, false), '/C:/Users/me/project');
  assert.equal(shown('\\\\host\\share\\project', true, false), '//host/share/project');
  assert.equal(shown('relative\\project', true, false), empty);
  assert.equal(shown('/home/me/project', false, false), '/home/me/project');
  assert.equal(shown('C:\\Users\\me', true, true), 'C:\\Users\\me');
  assert.equal(shown('/home/me/project', false, true), empty);
});
