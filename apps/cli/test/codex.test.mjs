import { packets, receiver, MAX_FRAME_BYTES } from '@cc-desk-tunnel/protocol';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { t as words } from '../src/i18n.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  mkdirSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { basename, join, resolve } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { createServer } from 'node:http';
import { createProxyServer } from '../../server/src/server.ts';
import { defaultCertificate } from '../../server/test/fixtures/web-certificates.ts';

import { parseCodex } from '../src/codex.mjs';
import { sessions } from '../../server/src/codex.ts';

test('Codex defaults to YOLO, including on resume', () => {
  for (const flag of [
    '--yolo',
    '--dangerously-skip-permissions',
    '--dangerously-bypass-approvals-and-sandbox',
  ]) {
    assert.equal(parseCodex(['-c', flag]).yolo, true);
    assert.throws(() => parseCodex([flag, '--permission-mode', 'default']));
  }
  assert.equal(parseCodex(['-c']).yolo, true);
  assert.equal(parseCodex(['-p', '--yolo', '任务']).print, '任务');
  assert.equal(parseCodex(['--permission-mode', 'default']).yolo, false);
  assert.equal(parseCodex(['--no-yolo']).yolo, false);
  assert.throws(() => parseCodex(['--no-yolo', '--yolo']));
  assert.throws(() => parseCodex(['-c', '-r', 'a']));
});

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'codexdt-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 6 }));
  return root;
}

test(
  'reports the bundled Codex version and ignores Codex on PATH',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const root = temporary(t);
    const onPath = join(root, 'codex');
    const explicit = join(root, 'custom-codex');
    const install = join(root, 'install');
    const bundled = join(install, 'vendor', 'codex', 'bin', 'codex');
    const resolver = join(install, 'codex-command.mjs');
    writeFileSync(onPath, '#!/bin/sh\necho codex-cli 9.1.0\n', { mode: 0o700 });
    writeFileSync(explicit, '#!/bin/sh\necho codex-cli 9.2.0\n', { mode: 0o700 });
    mkdirSync(join(bundled, '..'), { recursive: true });
    // Alone in a folder laid out as the package is; its words still come from the catalogs.
    writeFileSync(
      resolver,
      readFileSync(resolve('apps/cli/src/codex-command.mjs'), 'utf8').replace(
        "'./i18n.mjs'",
        JSON.stringify(pathToFileURL(resolve('apps/cli/src/i18n.mjs')).href),
      ),
    );
    const env = { ...process.env, PATH: root, CODEXDT_CODEX_PATH: '' };
    const report = async (override) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [resolve('apps/cli/bin/codexdt.mjs'), '--codex-version'],
        { env: { ...env, CODEXDT_CODEX_PATH: override } },
      );
      return stdout.trim();
    };
    await assert.rejects(report(''), (e) => e.stderr.includes(words('cli:codex.noProjectCodex')));
    assert.equal(await report(explicit), 'codex-cli 9.2.0');
    await assert.rejects(report(join(root, 'missing')), /CODEXDT_CODEX_PATH/);
    writeFileSync(bundled, '#!/bin/sh\necho codex-cli 9.3.0\n', { mode: 0o700 });
    writeFileSync(
      join(install, 'report.mjs'),
      "globalThis.__CCDT_VERSION__ = 'test-package';\n" +
        "const { localCodex } = await import('./codex-command.mjs');\n" +
        "console.log(localCodex()?.version ?? 'missing');\n",
    );
    const bundledReport = async () => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [join(install, 'report.mjs')],
        {
          env: { ...env, CODEXDT_CODEX_PATH: explicit },
        },
      );
      return stdout.trim();
    };
    assert.equal(await bundledReport(), '9.3.0');
    unlinkSync(bundled);
    assert.equal(await bundledReport(), 'missing');
  },
);

test('Codex history is scoped and survives reopening', (t) => {
  const root = temporary(t);
  const first = sessions(root, 'a', 'C:\\Work', true);
  const { id } = first.select();
  first.save(id, 'thread');
  assert.equal(sessions(root, 'a', 'c:\\work', true).select('latest').thread, 'thread');
  assert.throws(() => first.select('claude-id'), /Claude/);
  assert.throws(() => sessions(root, 'b', 'C:\\Work', true).select(id));
  assert.throws(() => sessions(root, 'a', 'D:\\Work', true).select('latest'));
});

test(
  'TLS, official app-server, client-only tools, denial and restart',
  { skip: !process.env.TEST_CODEX_CLI },
  async (t) => {
    let server, model;
    t.after(async () => {
      model?.close();
      await server?.close();
    });
    const root = temporary(t);
    const cwd = join(root, 'client');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'input'), '中文');
    const calls = [],
      nativeCalls = [],
      hostedCalls = [];
    let testingHosted = false;
    model = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (!req.url.endsWith('/responses')) {
        res.writeHead(404).end();
        return;
      }
      const request = JSON.parse(body);
      const native = request.tools.some((t) => t.name === 'exec_command');
      const history = testingHosted ? hostedCalls : native ? nativeCalls : calls;
      history.push(request);
      const n = history.length;
      if (n > 10) {
        res.writeHead(400).end('model failure');
        return;
      }
      const needsCommand = testingHosted
        ? !request.input
            .slice(request.input.findLastIndex((item) => item.role === 'user') + 1)
            .some((item) => item.type === 'function_call_output')
        : n % 2 === 1;
      const item = needsCommand
        ? {
            type: 'function_call',
            name: native ? 'exec_command' : 'client_shell',
            arguments: JSON.stringify(
              native
                ? { cmd: 'cat input >> native-output && grep 中文 native-output' }
                : testingHosted
                  ? { command: 'cat input >> hosted-output && grep 中文 hosted-output' }
                  : { command: 'cat input >> output && grep 中文 output' },
            ),
            call_id: 'cmd' + n,
            id: 'fc' + n,
          }
        : {
            type: 'message',
            role: 'assistant',
            id: 'msg' + n,
            content: [{ type: 'output_text', text: '完成' }],
          };
      if (native && n === 9) {
        const tool = request.tools.find((t) => t.name?.startsWith('client_mcp_sample'));
        if (tool) {
          item.name = tool.name;
          item.arguments = '{}';
        }
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'response.created', response: { id: 'resp' + n } },
        { type: 'response.output_item.done', item, output_index: 0 },
        {
          type: 'response.completed',
          response: { id: 'resp' + n, output: [], status: 'completed' },
        },
      ])
        res.write('data: ' + JSON.stringify(event) + '\n\n');
      res.end();
    });
    await new Promise((r) => model.listen(0, '127.0.0.1', r));
    writeFileSync(
      join(root, 'config.toml'),
      `model_provider = "mock"
model = "gpt-5"
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:${model.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`,
    );
    const codexPath = join(root, 'run');
    writeFileSync(
      codexPath,
      '#!/bin/sh\nexport HOME="$(dirname "$0")" CODEX_HOME="$(dirname "$0")"\nexec "$TEST_CODEX_CLI" "$@"\n',
      { mode: 0o700 },
    );
    const token = 'a'.repeat(32);

    const env = { ...process.env, CCDT_TOKEN: token, CCDT_CONFIG_DIR: root };
    const run = (...args) =>
      promisify(execFile)(
        process.execPath,
        [resolve('apps/cli/bin/codexdt.mjs'), '--line', ...args, '-p', '测试'],
        { cwd, env, timeout: 20000 },
      );
    async function start() {
      server = createProxyServer({
        token,
        dataDir: join(root, 'server'),
        codexPath,
        tunnel: {},
        claude: { executable: join(root, 'no-claude') },
        tls: defaultCertificate,
        files: false,
      });
      const url = (await server.listen(0)).replace('https:', 'wss:') + '/ws';
      await promisify(execFile)(
        process.execPath,
        [
          resolve('apps/cli/bin/codexdt.mjs'),
          'login',
          url,
          '--no-save',
          '--fingerprint',
          new X509Certificate(defaultCertificate.cert).fingerprint256,
        ],
        { cwd, env, timeout: 10000 },
      );
    }
    await start();
    const first = await run();
    assert.equal(first.stdout.trim(), '完成');
    assert.equal(readFileSync(join(cwd, 'output'), 'utf8'), '中文');
    assert.ok(calls[0].tools.some((tool) => tool.name === 'client_shell'));
    const id = first.stderr.match(/codex-[\da-f-]+/)[0];
    await server.close();
    await start();
    await run('-c', '--no-yolo');
    function checkResume(request) {
      const messages = request.input.filter((item) => item.type === 'message');
      assert.equal(messages.at(-1).role, 'user');
      const reminder = messages.findLastIndex(
        (item) =>
          item.role === 'developer' &&
          JSON.stringify(item.content).includes('Connected client project:'),
      );
      assert.ok(
        reminder >
          messages.findLastIndex((item, i) => i < messages.length - 1 && item.role === 'user') &&
          reminder >= 0,
      );
    }
    checkResume(calls[2]);
    assert.match(JSON.stringify(calls[3].input), /User denied/);
    assert.equal(readFileSync(join(cwd, 'output'), 'utf8'), '中文');
    await run('-r', id, '--yolo');
    assert.equal(readFileSync(join(cwd, 'output'), 'utf8'), '中文中文');
    assert.ok(!existsSync(join(root, 'server', 'codex', 'empty', 'output')));
    await assert.rejects(run('-r', 'claude'), /Claude/);
    const { default: pty } = await import('node-pty');
    const terminal = pty.spawn(
      process.execPath,
      [resolve('apps/cli/bin/codexdt.mjs'), '--line', '-c', '--no-yolo'],
      { cwd, env },
    );
    terminal.resize(92, 34);
    const inputs = [
      ['codex> ', '第一轮'],
      ['[y/N] ', 'n'],
      ['codex> ', '第二轮'],
      ['[y/N] ', 'y'],
      ['codex> ', '/exit'],
    ];
    let output = '';
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        terminal.kill();
        reject(Error(output));
      }, 15000);
      terminal.onData((chunk) => {
        output += chunk;
        if (inputs.length && output.includes(inputs[0][0])) {
          terminal.write(inputs.shift()[1] + '\r');
          output = '';
        }
      });
      terminal.onExit(({ exitCode }) => {
        clearTimeout(timeout);
        exitCode ? reject(Error(output)) : resolve();
      });
    });
    assert.equal(inputs.length, 0);
    assert.equal(readFileSync(join(cwd, 'output'), 'utf8'), '中文中文中文');
    await assert.rejects(
      run('-c'),
      (e) => e.code === 1 && e.stdout === '' && /400|model failure/.test(e.stderr),
    );
    assert.match(JSON.stringify(calls[0].input), /use client_shell to write the changes/);
    for (const request of calls) {
      assert.ok(request.tools.some((t) => t.name === 'client_shell'));
      assert.ok(
        !request.tools.some((t) =>
          ['shell', 'exec_command', 'apply_patch', 'view_image'].includes(t.name),
        ),
      );
    }
    await t.test(
      'server TUI runs without client Codex and resumes with local approval',
      async () => {
        testingHosted = true;
        async function show(expected, args, prompt) {
          const terminal = pty.spawn(
            process.execPath,
            [resolve('apps/cli/bin/codexdt.mjs'), ...args],
            {
              cwd,
              env: {
                ...env,
                CODEXDT_CODEX_PATH: join(root, 'no-client-codex'),
                TERM: 'xterm-256color',
              },
              cols: 110,
              rows: 32,
            },
          );
          let display = '',
            denied = false,
            finished = false,
            sent = false;
          await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
              terminal.kill();
              reject(
                Error(
                  `expected ${expected}, got ${hostedCalls.length}, finished ${finished}, tools ${JSON.stringify(hostedCalls.map((call) => call.tools?.map((tool) => tool.name)))}\n${display.slice(-2000)}`,
                ),
              );
            }, 20000);
            terminal.onData((chunk) => {
              display += chunk;
              if (chunk.includes('[6n')) terminal.write('\x1b[1;1R');
              if (prompt && !sent && display.includes('Ask Codex to do anything')) {
                sent = true;
                setTimeout(() => terminal.write(prompt), 100);
                setTimeout(() => terminal.write('\r'), 250);
              }
              if (
                !denied &&
                display.includes(words('cli:codex.allowCommand').replace(' [y/N] ', ''))
              ) {
                denied = true;
                terminal.write('n');
              }
              if (!finished && hostedCalls.length >= expected && chunk.includes('state=done')) {
                finished = true;
                terminal.resize(102, 33);
                // Copied through the client's terminal (OSC 52), not to the server's clipboard.
                setTimeout(() => terminal.write('/copy'), 150);
                setTimeout(() => terminal.write('\r'), 600);
                setTimeout(() => terminal.write('\x03'), 1500);
                setTimeout(() => terminal.write('\x03'), 1800);
              }
            });
            terminal.onExit(({ exitCode }) => {
              clearTimeout(timeout);
              finished && exitCode === 0 ? resolve() : reject(Error(display.slice(-2000)));
            });
          });
          assert.doesNotMatch(display, /No active thread is available/);
          assert.ok(
            display.includes('\x1b]52;c;' + Buffer.from('完成').toString('base64')),
            display.slice(-2000),
          );
          // The header box names the server's empty directory, as ccdt's names the server's; the footer under the
          // composer names the client's.
          assert.ok(display.includes(join('codex', 'empty')), display.slice(-2000));
          assert.ok(display.includes(join(basename(root), 'client')), display.slice(-2000));
          return { id: display.match(/codex-[\da-f-]+/)?.[0], denied };
        }
        try {
          const first = await show(2, [], '服务端终端测试');
          assert.ok(first.id);
          assert.equal(readFileSync(join(cwd, 'hosted-output'), 'utf8'), '中文');
          await server.close();
          await start();
          const resumed = await show(4, ['-c', '--no-yolo', '续聊并拒绝命令']);
          assert.equal(resumed.id, first.id);
          assert.equal(resumed.denied, true);
          assert.ok(hostedCalls.some((call) => /User denied/.test(JSON.stringify(call.input))));
          const script = await promisify(execFile)(
            process.execPath,
            [resolve('apps/cli/bin/codexdt.mjs'), '-c', '--no-yolo', '-p', '脚本续聊'],
            {
              cwd,
              env: { ...env, CODEXDT_CODEX_PATH: join(root, 'no-client-codex') },
              timeout: 15000,
            },
          );
          assert.equal(script.stdout.trim(), '完成');
          assert.ok(script.stderr.includes(first.id));
          assert.equal(readFileSync(join(cwd, 'hosted-output'), 'utf8'), '中文');
          assert.ok(!existsSync(join(root, 'server', 'codex', 'empty', 'hosted-output')));
          // The TUI may also request a title. Identify turns by their actual user input.
          const resumedRequest = hostedCalls.find((request) =>
            request.input.some(
              (item) =>
                item.role === 'user' && JSON.stringify(item.content).includes('续聊并拒绝命令'),
            ),
          );
          assert.ok(resumedRequest);
          checkResume(resumedRequest);
          for (const request of [hostedCalls[0], resumedRequest]) {
            const input = JSON.stringify(request.input);
            assert.match(
              input,
              /read-only sandbox and approval policy describe the server filesystem only/,
            );
            assert.match(input, /use client_shell to write the changes/);
          }
          for (const request of hostedCalls) {
            assert.ok(request.tools.some((tool) => tool.name === 'client_shell'));
            assert.ok(
              !request.tools.some((tool) =>
                ['shell', 'exec_command', 'apply_patch', 'view_image'].includes(tool.name),
              ),
            );
          }
        } finally {
          testingHosted = false;
        }
      },
    );
    await t.test('official remote exec → TUI → exec with the same project and thread', async () => {
      const clientHome = join(root, 'native-home');
      mkdirSync(clientHome);
      const nativeEnv = {
        ...env,
        HOME: clientHome,
        CODEX_HOME: clientHome,
        TERM: 'xterm-256color',
        CODEXDT_CODEX_PATH: process.env.TEST_CODEX_CLI,
      };
      const binary = process.env.TEST_CODEXDT_BIN || process.execPath;
      const prefix = process.env.TEST_CODEXDT_BIN ? [] : [resolve('apps/cli/bin/codexdt.mjs')];
      if (process.env.TEST_CODEXDT_BIN) delete nativeEnv.CODEXDT_CODEX_PATH;
      const script = (...args) =>
        promisify(execFile)(binary, [...prefix, '--native', ...args, '-p', '客户端测试'], {
          cwd,
          env: nativeEnv,
          timeout: 20000,
        });
      const created = await script();
      assert.equal(created.stdout.trim(), '完成');
      const sessionId = created.stderr.match(/codex-[\da-f-]+/)[0];
      assert.ok(sessionId !== id);
      assert.equal(readFileSync(join(cwd, 'native-output'), 'utf8'), '中文');
      await server.close();
      await start();
      const tui = pty.spawn(binary, [...prefix, '--native', '-c'], {
        cwd,
        env: nativeEnv,
        cols: 110,
        rows: 32,
      });
      let display = '',
        sent = false,
        finished = false;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          tui.kill();
          reject(Error(display.slice(-800)));
        }, 25000);
        tui.onData((chunk) => {
          if (chunk.includes('[6n')) tui.write('\x1b[1;1R');
          display += chunk.replace(/\x1b\[[\d;?<>:]*[a-zA-Z]/g, '');
          if (!sent && display.includes('完成')) {
            sent = true;
            tui.resize(102, 33);
            setTimeout(() => tui.write('继续测试'), 350);
            setTimeout(() => tui.write('\r'), 650);
          }
          if (!finished && nativeCalls.length === 4 && chunk.includes('state=done')) {
            finished = true;
            setTimeout(() => tui.write('\x03'), 150);
            setTimeout(() => tui.write('\x03'), 350);
          }
        });
        tui.onExit(({ exitCode }) => {
          clearTimeout(timer);
          finished && exitCode === 0 ? resolve() : reject(Error(display.slice(-800)));
        });
      });
      assert.ok(display.includes(sessionId));
      assert.doesNotMatch(display, /No active thread is available/);
      assert.match(JSON.stringify(nativeCalls[2].input), /继续测试/);
      assert.equal(readFileSync(join(cwd, 'native-output'), 'utf8'), '中文中文');
      assert.equal((await script('-r', sessionId)).stdout.trim(), '完成');
      assert.equal(readFileSync(join(cwd, 'native-output'), 'utf8'), '中文中文中文');
      assert.ok(!existsSync(join(root, 'server', 'codex', 'empty', 'native-output')));
      await script('-r', sessionId, '--no-yolo');
      assert.equal(readFileSync(join(cwd, 'native-output'), 'utf8'), '中文中文中文');
      const img = join(cwd, 'test.png');
      writeFileSync(img, readFileSync('apps/desktop/public/assets/icon-192.png'));
      writeFileSync(
        join(clientHome, 'config.toml'),
        '[mcp_servers.sample]\ncommand = ' +
          JSON.stringify(process.execPath) +
          '\nargs = ' +
          JSON.stringify([resolve('apps/cli/test/fixtures/codex-mcp.mjs'), join(cwd, 'input')]) +
          '\n',
      );
      await script('-i', img);
      assert.ok(nativeCalls[8].tools.some((t) => t.name?.startsWith('client_mcp_sample')));
      assert.ok(
        nativeCalls[8].tools.some((t) => t.tools?.some((tool) => tool.name === 'spawn_agent')),
      );
      assert.ok(
        nativeCalls[8].input.some((i) => i.content?.some?.((v) => v.type === 'input_image')),
      );
      assert.match(JSON.stringify(nativeCalls[9].input.at(-1)), /client-mcp-中文/);
    });
  },
);

test(
  'aborting a client command terminates its process group',
  { skip: process.platform === 'win32', timeout: 5000 },
  async () => {
    const { execute } = await import('../src/codex-shell.mjs');
    const abort = new AbortController();
    const running = execute('sleep 60 && echo unexpected', abort.signal);
    setTimeout(() => abort.abort(), 100);
    const result = await running;
    assert.equal(result.success, false);
    assert.doesNotMatch(result.text, /unexpected/);
  },
);

test('large TUI history and binary executor messages remain separate', () => {
  const history = Buffer.from('中文'.repeat(120000));
  const binary = Buffer.alloc(510000, 255);
  const received = new Map();
  const accept = receiver((lane, data, flag) => received.set(lane, [data, flag]));
  const rpc = packets('rpc', history),
    exec = packets('executor', binary, true);
  while (rpc.length || exec.length) {
    for (const part of [rpc.shift(), exec.shift()]) {
      if (!part) continue;
      assert.ok(Buffer.byteLength(JSON.stringify(part)) < MAX_FRAME_BYTES);
      accept(part);
    }
  }
  assert.deepEqual(received.get('executor'), [binary, true]);
  assert.deepEqual(received.get('rpc'), [history, false]);
});

test('codexdt works on the service’s Codex sessions where it has them, as the ccdt commands they are', async () => {
  const { parseCodex: parse, sessionArgs, throughSessions } = await import('../src/codex.mjs');
  const withCodex = { agents: ['claude', 'codex'] };
  assert.equal(throughSessions(parse([]), withCodex), true);
  assert.equal(throughSessions(parse([]), { agents: ['claude'] }), false);
  assert.equal(throughSessions(parse([]), {}), false);
  for (const old of [['--line'], ['--native'], ['--legacy'], ['-i', 'a.png']])
    assert.equal(throughSessions(parse(old), withCodex), false, old.join(' '));
  assert.deepEqual(sessionArgs(parse([])), ['new', '--agent', 'codex', '--yolo']);
  // -p takes ccdt -p's output formats.
  assert.deepEqual(sessionArgs(parse(['-p', '--output-format', 'json', 'go'])), [
    '-p',
    '--output-format',
    'json',
    '--agent',
    'codex',
    '--yolo',
    'go',
  ]);
  assert.deepEqual(sessionArgs(parse(['-c', '--no-yolo'])), [
    '--agent',
    'codex',
    '--permission-mode',
    'default',
  ]);
  assert.deepEqual(sessionArgs(parse(['fix', 'it', '-m', 'gpt-x'])), [
    'new',
    '--agent',
    'codex',
    '--yolo',
    '--model',
    'gpt-x',
    '--message',
    'fix it',
  ]);
  assert.deepEqual(sessionArgs(parse(['-r', 'ab12', '--server', 'mac'])), [
    'open',
    'ab12',
    '--agent',
    'codex',
    '--server',
    'mac',
    '--yolo',
  ]);
  assert.deepEqual(sessionArgs(parse(['-p', 'run', 'tests', '-c'])), [
    '-p',
    '-c',
    '--agent',
    'codex',
    '--yolo',
    'run tests',
  ]);
});
