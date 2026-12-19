import { projectBridge } from './codex-project.mjs';
import { executorGuard } from './codex-guard.mjs';
import { RESTORE } from './terminal.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { delimiter, join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { WebSocket, WebSocketServer } from 'ws';
import { packets, receiver } from '@cc-desk-tunnel/protocol';
import { currentLanguage, t } from './i18n.mjs';

// A copy of process.env is a plain object: on Windows its PATH is spelled `Path`, and a second `PATH` key would
// replace it in the child, leaving only what was prepended.
export function prependPath(env, directory) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  env[key] = env[key] ? directory + delimiter + env[key] : directory;
}

export const safeId = (id) => String(id).replace(/[^\w.:-]/g, '');

function restoreTerminal() {
  if (!process.stdout.isTTY) return;
  if (process.stdin.isTTY) process.stdin.setRawMode?.(false);
  process.stdout.write(RESTORE);
}

export function nativeChat(service, v, [file, ...prefix]) {
  return new Promise((resolve, reject) => {
    const secret = () => randomBytes(32).toString('hex');
    const token = secret(),
      capability = secret();
    const env = { ...process.env };
    delete env.CCDT_TOKEN;
    const tools = join(dirname(file), '..', 'codex-path');
    if (existsSync(tools)) prependPath(env, tools);
    if (process.platform === 'win32') {
      const pwsh = fileURLToPath(new URL('./vendor/pwsh/', import.meta.url));
      if (existsSync(pwsh)) prependPath(env, pwsh);
    }
    const ui = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      verifyClient: ({ req }) =>
        !req.headers.origin && req.headers.authorization === 'Bearer ' + token,
    });
    let tui,
      executor,
      remote,
      local,
      done = false;
    const timeout = setTimeout(() => finish(1, t('cli:codex.startTimeout')), 60000);
    function finish(code, message) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      service.off('message', messageFromServer);
      service.off('end', lost);
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
      project.close();
      remote?.terminate();
      local?.terminate();
      ui.close();
      const settle = () => (message ? reject(Error(message)) : resolve(code));
      let waiting = false;
      for (const child of [tui, executor]) {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill();
          const kill = setTimeout(() => child.kill('SIGKILL'), 2000).unref();
          child.once('close', () => clearTimeout(kill));
          // A TUI ended from here (tunnel lost, timeout, SIGTERM) never restores the screen itself.
          if (child === tui && !v.print) {
            waiting = true;
            child.once('close', () => {
              restoreTerminal();
              settle();
            });
          }
        }
      }
      if (!waiting) settle();
    }
    function lost() {
      finish(1, t('cli:codex.tunnelLost'));
    }
    function cancel() {
      finish(130);
    }
    // The foreground TUI handles terminal keystrokes and restores the screen.
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    service.once('end', lost);
    function transmit(lane, raw, binary) {
      if (!done)
        for (const part of packets(lane, raw, binary))
          service.send({ type: 'codex', action: 'packet', ...part });
    }
    const project = projectBridge({
      file,
      prefix,
      env,
      yolo: v.yolo,
      images: v.image,
      interactive: !v.print,
      toUi: (m) => {
        if (remote?.readyState === WebSocket.OPEN) remote.send(JSON.stringify(m));
      },
      toHost: (m) => transmit('rpc', Buffer.from(JSON.stringify(m)), false),
    });
    const guard = executorGuard({
      yolo: v.yolo,
      ask: (thread, message) => project.ask(thread, message),
    });
    // Executor requests keep their order while one waits for the user.
    let executorQueue = Promise.resolve();
    function toExecutor(data, binary) {
      executorQueue = executorQueue
        .then(async () => {
          const refused = await guard.check(data);
          if (done) return;
          if (refused) {
            for (const id of refused.ids)
              if (id != null)
                transmit(
                  'executor',
                  Buffer.from(
                    JSON.stringify({
                      id,
                      error: { code: -32001, message: t('cli:codex.refused') },
                    }),
                  ),
                  false,
                );
          } else if (local?.readyState === WebSocket.OPEN) local.send(data, { binary });
          else finish(1, t('cli:codex.executorOffline'));
        })
        .catch((e) => finish(1, e.message));
    }
    function forward(lane, ws) {
      ws.on('message', (raw, binary) => {
        if (done) return;
        if (lane === 'executor') return transmit(lane, raw, binary);
        try {
          const message = JSON.parse(raw.toString());
          guard.fromUi(message);
          project.fromUi(message).catch((e) => finish(1, e.message));
        } catch (e) {
          finish(1, e.message);
        }
      });
      ws.on('error', () => finish(1, t('cli:codex.localChannel')));
    }
    const receive = receiver((lane, data, binary) => {
      if (lane === 'rpc') {
        const message = JSON.parse(data.toString());
        guard.fromHost(message);
        project.fromHost(message).catch((e) => finish(1, e.message));
      } else toExecutor(data, binary);
    });
    function messageFromServer(m) {
      if (m.type !== 'codex' || done) return;
      if (m.action === 'error') return finish(1, m.message);
      if (m.action === 'packet') {
        try {
          receive(m);
        } catch (e) {
          finish(1, e.message);
        }
        return;
      }
      if (m.action !== 'native' || tui) return;
      // Remote resume rejects CLI permission overrides. The gateway sets
      // sandbox and approvals on both thread/start and thread/resume.
      if (m.thread && !/^[0-9a-f-]{36}$/i.test(m.thread))
        return finish(1, t('cli:codex.badSession'));
      console.error(
        t(v.yolo ? 'cli:codex.sessionYolo' : 'cli:codex.session', { id: safeId(m.id) }),
      );
      const args = [
        ...prefix,
        ...(v.print ? ['exec'] : []),
        '--remote',
        'ws://127.0.0.1:' + ui.address().port,
        '--remote-auth-token-env',
        'CODEXDT_TUI_TOKEN',
      ];
      if (v.model) args.push('-m', v.model);
      if (m.thread) args.push('resume', m.thread);
      if (v.print || v.prompt) args.push('--', v.print || v.prompt);
      tui = spawn(file, args, {
        stdio: v.print ? ['ignore', 'inherit', 'inherit'] : 'inherit',
        env: { ...env, CODEXDT_TUI_TOKEN: token },
      });
      tui.once('error', (e) => finish(1, e.message));
      tui.once('exit', (code, signal) => finish(code ?? (signal === 'SIGINT' ? 130 : 1)));
    }
    service.on('message', messageFromServer);
    ui.on('error', (e) => finish(1, e.message));
    ui.on('connection', (ws) => {
      if (done || remote) {
        ws.terminate();
        return;
      }
      clearTimeout(timeout);
      remote = ws;
      forward('rpc', ws);
    });
    ui.on('listening', () => {
      if (done || service.ended) return lost();
      executor = spawn(
        file,
        [
          ...prefix,
          'exec-server',
          '--listen',
          'ws://127.0.0.1:0',
          '--ws-auth',
          'capability-token',
          '--ws-token-sha256',
          createHash('sha256').update(capability).digest('hex'),
        ],
        { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
      );
      executor.once('error', (e) => finish(1, e.message));
      executor.once('exit', () => finish(1, t('cli:codex.upgradeLocal')));
      createInterface({ input: executor.stdout }).once('line', (url) => {
        if (done) return;
        if (!/^ws:\/\/127\.0\.0\.1:\d+$/.test(url))
          return finish(1, t('cli:codex.badExecutorPort'));
        local = new WebSocket(url, { headers: { Authorization: 'Bearer ' + capability } });
        forward('executor', local);
        local.once('close', () => finish(1, t('cli:codex.executorClosed')));
        local.once('open', () =>
          service.send({
            type: 'codex',
            action: 'native',
            cwd: process.cwd(),
            language: currentLanguage(),
            windows: process.platform === 'win32',
            resume: v.continue ? 'latest' : v.resume,
            yolo: v.yolo,
          }),
        );
      });
    });
  });
}
