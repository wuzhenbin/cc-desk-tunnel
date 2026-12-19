import { test } from 'node:test';
import assert from 'node:assert/strict';
import { t as words } from '../src/i18n.mjs';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  historyPage,
  preferenceWrite,
  editableSettings,
  clientPlatform,
  windowsConfigResponse,
} from '../../server/src/codex-capabilities.ts';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-project-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 6 }));
  return root;
}
test('scoped history continues after 100 entries and preserves native cursors', () => {
  const ids = Array.from({ length: 205 }, (_, i) => String(i));
  const first = historyPage(ids, {});
  const same = historyPage(ids, { cursor: first.next('opaque') });
  assert.equal(same.query.cursor, 'opaque');
  assert.deepEqual(same.query.includedThreadIds, ids.slice(0, 100));
  const second = historyPage(ids, { cursor: same.next() });
  assert.deepEqual(second.query.includedThreadIds, ids.slice(100, 200));
  const last = historyPage(ids, { cursor: second.next() });
  assert.deepEqual(last.query.includedThreadIds, ids.slice(200));
  assert.equal(last.next(), null);
});
test('settings do not accept server paths, credential changes or foreign roots', () => {
  const edit = { keyPath: 'model_reasoning_effort', value: 'high' };
  assert.ok(preferenceWrite('config/value/write', edit));
  assert.ok(!preferenceWrite('config/value/write', { ...edit, filePath: '/other/home' }));
  assert.ok(
    !preferenceWrite('config/batchWrite', {
      edits: [edit, { keyPath: 'mcp_servers.unknown.command', value: 'bad' }],
    }),
  );
  assert.deepEqual(
    editableSettings({ sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/'] } })
      .sandboxPolicy.writableRoots,
    [],
  );
});
test(
  'client app-server handles project skill selection, file search and shell locally',
  { skip: !process.env.TEST_CODEX_CLI, timeout: 20000 },
  async (t) => {
    let bridge;
    t.after(() => bridge?.close());
    const home = temporary(t);
    const dir = join(home, 'skills', 'example');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'SKILL.md');
    writeFileSync(path, '---\nname: example\ndescription: test command\n---\nclient-skill-content');
    const { projectBridge } = await import('../src/codex-project.mjs');
    const ui = [],
      host = [];
    bridge = projectBridge({
      file: process.env.TEST_CODEX_CLI,
      prefix: [],
      yolo: true,
      env: { ...process.env, HOME: home, CODEX_HOME: home },
      toUi: (m) => ui.push(m),
      toHost: (m) => host.push(m),
    });
    await bridge.fromUi({ id: 1, method: 'skills/list', params: {} });
    await bridge.fromHost({ id: 1, result: { data: [{ skills: [{ name: 'remote' }] }] } });
    const listed = ui.at(-1).result.data[0].skills;
    assert.ok(listed.some((s) => s.name === 'remote'));
    const selected = listed.find((s) => s.name === 'example');
    assert.ok(selected);
    await bridge.fromUi({
      id: 2,
      method: 'turn/start',
      params: { input: [{ type: 'skill', name: 'example', path: selected.path }] },
    });
    assert.match(host.at(-1).params.input[0].text, /client-skill-content/);
    await bridge.fromUi({
      id: 3,
      method: 'fuzzyFileSearch',
      params: { query: 'codex-project', roots: [] },
    });
    assert.ok(ui.at(-1).result.files.some((file) => file.path.includes('codex-project')));
    await bridge.fromUi({
      id: 4,
      method: 'thread/shellCommand',
      params: {
        command: 'echo client-local > "' + join(home, 'result') + '"',
        threadId: 'remote-thread',
      },
    });
    for (let i = 0; i < 100 && !ui.some((m) => m.method === 'turn/completed'); i++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(readFileSync(join(home, 'result'), 'utf8').trim(), 'client-local');
    assert.ok(
      ui.some((m) => m.method === 'turn/completed' && m.params.threadId === 'remote-thread'),
    );
    assert.equal(host.length, 2);
  },
);

for (const windows of [false, true])
  test(
    `native gateway skills, hooks, MCP and settings for ${windows ? 'Windows' : 'POSIX'} clients`,
    { skip: !process.env.TEST_CODEX_CLI, timeout: 20000 },
    async (t) => {
      const { spawn } = await import('node:child_process');
      const { once, EventEmitter } = await import('node:events');
      const { createInterface } = await import('node:readline');
      const { WebSocket } = await import('ws');
      const { packets, receiver } = await import('@cc-desk-tunnel/protocol');
      const { nativeCodex } = await import('../../server/src/codex-native.ts');
      const { sessions } = await import('../../server/src/codex.ts');
      let exec, ws;
      const socket = new EventEmitter();
      t.after(() => {
        socket.emit('close');
        ws?.terminate();
        exec?.kill();
      });
      const server = temporary(t),
        cwd = temporary(t);
      const dir = join(server, 'skills', 'remote-test');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'SKILL.md'),
        '---\nname: remote-test\ndescription: service skill\n---\nserver skill',
      );
      mkdirSync(join(dir, 'agents'));
      mkdirSync(join(dir, 'assets'));
      writeFileSync(
        join(dir, 'assets', 'icon.png'),
        readFileSync('apps/desktop/public/assets/icon-192.png'),
      );
      writeFileSync(
        join(dir, 'agents', 'openai.yaml'),
        'interface:\n  display_name: Remote Test\n  icon_small: ./assets/icon.png\n  icon_large: ./assets/icon.png\n',
      );
      writeFileSync(
        join(server, 'hooks.json'),
        JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } }),
      );
      writeFileSync(join(server, 'input'), 'server-only');
      writeFileSync(
        join(server, 'config.toml'),
        `model_provider="mock"
[model_providers.mock]
name="mock"
base_url="http://127.0.0.1:1/v1"
wire_api="responses"
[mcp_servers.remote_test]
command=${JSON.stringify(process.execPath)}
args=${JSON.stringify([join(process.cwd(), 'apps/cli/test/fixtures/codex-mcp.mjs'), join(server, 'input')])}
`,
      );
      const executable = join(server, 'run');
      writeFileSync(
        executable,
        '#!/bin/sh\nexport HOME="$(dirname "$0")" CODEX_HOME="$(dirname "$0")"\nexec "$TEST_CODEX_CLI" "$@"\n',
        { mode: 0o700 },
      );
      const token = 'b'.repeat(48);
      writeFileSync(join(cwd, 'token'), token, { mode: 0o600 });
      exec = spawn(
        process.env.TEST_CODEX_CLI,
        [
          'exec-server',
          '--listen',
          'ws://127.0.0.1:0',
          '--ws-auth',
          'capability-token',
          '--ws-token-file',
          join(cwd, 'token'),
        ],
        { cwd, env: { ...process.env, HOME: cwd, CODEX_HOME: cwd } },
      );
      const [url] = await once(createInterface({ input: exec.stdout }), 'line');
      ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + token } });
      await once(ws, 'open');
      const pending = new Map();
      const project = windows ? String.raw`C:\work\project` : cwd;
      const store = sessions(server, 'device', project, windows);
      let id = 0;
      const ready = Promise.withResolvers();
      const receive = receiver((lane, bytes, binary) => {
        if (lane === 'executor') return ws.send(bytes, { binary });
        const message = JSON.parse(bytes);
        const waiter = pending.get(message.id);
        if (!waiter) return;
        pending.delete(message.id);
        if (message.error) waiter.reject(Error(message.error.message));
        else waiter.resolve(message.result);
      });
      const gateway = nativeCodex({
        root: server,
        start: { cwd: project, windows, yolo: true },
        store,
        session: store.select(),
        active: new Set(),
        executable,
        socket,
        send(action, data) {
          if (action === 'native') ready.resolve();
          if (action === 'packet') receive(data);
          if (action === 'error')
            for (const req of pending.values()) req.reject(Error(data.message));
        },
      });
      ws.on('message', (data, binary) => {
        for (const packet of packets('executor', data, binary))
          gateway({ action: 'packet', ...packet });
      });
      function rpc(method, params = {}) {
        const waiter = Promise.withResolvers();
        pending.set(++id, waiter);
        for (const packet of packets('rpc', Buffer.from(JSON.stringify({ method, params, id }))))
          gateway({ action: 'packet', ...packet });
        return waiter.promise;
      }
      await ready.promise;
      assert.equal((await rpc('initialize')).platformFamily, windows ? 'windows' : 'unix');
      const [row] = (await rpc('skills/list')).data;
      assert.equal(row.cwd, project);
      const remote = row.skills.find((s) => s.name === 'remote-test');
      assert.equal(remote.interface.displayName, 'Remote Test');
      for (const icon of ['iconSmall', 'iconLarge']) {
        if (windows) assert.equal(remote.interface[icon], undefined);
        else assert.ok(remote.interface[icon].endsWith('/assets/icon.png'));
      }
      assert.ok(remote.path.endsWith('/remote-test/SKILL.md'));
      const hooks = await rpc('hooks/list');
      assert.ok(hooks.data[0].hooks.some((h) => h.command === 'true'));
      assert.ok((await rpc('mcpServerStatus/list')).data.some((s) => s.name === 'remote_test'));
      assert.ok(Array.isArray((await rpc('plugin/installed')).marketplaces));
      const single = await rpc('config/value/write', {
        keyPath: 'model_reasoning_effort',
        value: 'high',
        mergeStrategy: 'replace',
      });
      const batch = await rpc('config/batchWrite', {
        edits: [{ keyPath: 'model', value: 'gpt-5', mergeStrategy: 'replace' }],
      });
      const { config } = await rpc('config/read');
      assert.equal(config.model_reasoning_effort, 'high');
      assert.equal(config.model, 'gpt-5');
      assert.match(readFileSync(join(server, 'config.toml'), 'utf8'), /model\s*=\s*"gpt-5"/);
      for (const saved of [single, batch]) {
        assert.equal(saved.status, 'ok');
        assert.ok(saved.version);
        if (windows) assert.equal(saved.filePath, String.raw`C:\codexdt-server\config.toml`);
        else assert.ok(saved.filePath.endsWith('/config.toml'));
      }
      await assert.rejects(
        rpc('config/value/write', {
          keyPath: 'model',
          filePath: join(cwd, 'bad'),
          value: 'bad',
          mergeStrategy: 'replace',
        }),
      );
      await assert.rejects(rpc('thread/resume', { threadId: 'unknown' }));
      const { thread } = await rpc('thread/start');
      assert.equal(thread.environments[0].cwd, project);
      assert.ok((await rpc('hooks/list', { threadId: thread.id })).data.length > 0);
      await rpc('thread/settings/update', {
        threadId: thread.id,
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      });
      const result = await rpc('mcpServer/tool/call', {
        threadId: thread.id,
        server: 'remote_test',
        tool: 'sample',
        arguments: {},
      });
      assert.equal(result.content[0].text, 'client-mcp-server-only');
    },
  );

test(
  'switching from full access to read only asks before a client MCP invocation',
  { skip: !process.env.TEST_CODEX_CLI, timeout: 20000 },
  async (t) => {
    let bridge;
    t.after(() => bridge?.close());
    const home = temporary(t);
    writeFileSync(
      join(home, 'config.toml'),
      '[mcp_servers.sample]\ncommand = ' +
        JSON.stringify(process.execPath) +
        '\nargs = ' +
        JSON.stringify([
          join(process.cwd(), 'apps/cli/test/fixtures/codex-mcp.mjs'),
          join(home, 'input'),
        ]) +
        '\n',
    );
    const { projectBridge } = await import('../src/codex-project.mjs');
    const sent = [];
    const prompt = Promise.withResolvers();
    bridge = projectBridge({
      file: process.env.TEST_CODEX_CLI,
      prefix: [],
      yolo: true,
      env: { ...process.env, HOME: home, CODEX_HOME: home },
      toHost: (m) => sent.push(m),
      toUi: (m) => {
        if (m.method === 'mcpServer/elicitation/request') prompt.resolve(m);
      },
    });
    await bridge.fromUi({ id: 1, method: 'thread/start', params: {} });
    const tool = sent[0].params.dynamicTools[0].name;
    await bridge.fromHost({
      method: 'thread/settings/updated',
      params: {
        threadId: 'a',
        threadSettings: { sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' },
      },
    });
    const call = bridge.fromHost({
      method: 'item/tool/call',
      id: 2,
      params: { threadId: 'a', tool, arguments: {} },
    });
    const request = await prompt.promise;
    await bridge.fromUi({ id: request.id, result: { action: 'decline' } });
    await call;
    assert.equal(sent.at(-1).result.success, false);
    assert.equal(sent.at(-1).result.contentItems[0].text, words('cli:codex.toolDenied'));
  },
);

test('remote TUI receives Windows path syntax for a Windows project on a Mac server', () => {
  const host = { platformFamily: 'unix', platformOs: 'macos', codexHome: '/srv/codex' };
  assert.deepEqual(clientPlatform(host, true), {
    platformFamily: 'windows',
    platformOs: 'windows',
    codexHome: '/srv/codex',
  });
  assert.equal(clientPlatform(host, false), host);
  assert.equal(host.platformFamily, 'unix');
});

test('Windows config response keeps override warnings and maps nested paths', () => {
  for (const name of [
    { type: 'user', file: '/srv/config.toml' },
    { type: 'project', dotCodexFolder: '/work/.codex' },
  ]) {
    const result = {
      status: 'okOverridden',
      filePath: '/home/test/config.toml',
      overriddenMetadata: { message: 'overridden', overridingLayer: { name } },
    };
    windowsConfigResponse(result);
    assert.equal(result.status, 'okOverridden');
    assert.equal(result.overriddenMetadata.message, 'overridden');
    assert.ok((name.file ?? name.dotCodexFolder).startsWith('C:\\codexdt-server\\override\\'));
    assert.equal(
      preferenceWrite('config/batchWrite', {
        filePath: result.filePath,
        edits: [{ keyPath: 'model', value: 'gpt-5' }],
      }),
      undefined,
    );
  }
});

for (const windows of [false, true])
  test(
    `server terminal saves allowed preferences for ${windows ? 'Windows' : 'POSIX'} clients`,
    { skip: !process.env.TEST_CODEX_CLI, timeout: 20000 },
    async (t) => {
      const { EventEmitter } = await import('node:events');
      const { nativeCodex } = await import('../../server/src/codex-native.ts');
      const { sessions } = await import('../../server/src/codex.ts');
      const socket = new EventEmitter();
      t.after(() => socket.emit('close'));
      const server = temporary(t);
      writeFileSync(
        join(server, 'config.toml'),
        'model_provider="mock"\n[model_providers.mock]\nname="mock"\nbase_url="http://127.0.0.1:1/v1"\nwire_api="responses"\n',
      );
      const executable = join(server, 'run');
      writeFileSync(
        executable,
        '#!/bin/sh\nexport HOME="$(dirname "$0")" CODEX_HOME="$(dirname "$0")"\nexec "$TEST_CODEX_CLI" "$@"\n',
        { mode: 0o700 },
      );
      const project = windows ? String.raw`C:\work\project` : server;
      const store = sessions(server, 'device', project, windows);
      const pending = new Map();
      let id = 0;
      const gateway = nativeCodex({
        root: server,
        start: { cwd: project, windows, yolo: false },
        store,
        session: store.select(),
        active: new Set(),
        executable,
        socket,
        send() {},
        terminal: {
          reply(message) {
            const waiter = pending.get(message.id);
            if (!waiter) return;
            pending.delete(message.id);
            if (message.error) waiter.reject(Error(message.error.message));
            else waiter.resolve(message.result);
          },
          stopped() {},
        },
      });
      t.after(() => gateway.close());
      function rpc(method, params = {}) {
        const waiter = Promise.withResolvers();
        pending.set(++id, waiter);
        gateway.fromTerminal({ method, params, id });
        return waiter.promise;
      }
      await rpc('initialize');
      const batch = await rpc('config/batchWrite', {
        edits: [{ keyPath: 'model', value: 'gpt-5', mergeStrategy: 'replace' }],
      });
      assert.equal(batch.status, 'ok');
      // The TUI runs on this server, so it gets the server's own path.
      assert.ok(batch.filePath.endsWith('config.toml'));
      assert.ok(!batch.filePath.startsWith('C:'));
      await rpc('config/value/write', {
        keyPath: 'model_reasoning_effort',
        value: 'high',
        mergeStrategy: 'replace',
      });
      assert.match(readFileSync(join(server, 'config.toml'), 'utf8'), /model\s*=\s*"gpt-5"/);
      await assert.rejects(
        rpc('config/value/write', {
          keyPath: 'sandbox_mode',
          value: 'danger-full-access',
          mergeStrategy: 'replace',
        }),
      );
    },
  );
