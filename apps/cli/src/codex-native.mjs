import { projectBridge } from './codex-project.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { WebSocket, WebSocketServer } from 'ws';
import { packets, receiver } from '@cc-desk-tunnel/protocol';

export function localCodex() {
  const explicit = process.env.CODEXDT_CODEX_PATH;
  const bundled = fileURLToPath(
    new URL(
      './vendor/codex/bin/' + (process.platform === 'win32' ? 'codex.exe' : 'codex'),
      import.meta.url,
    ),
  );
  if (!explicit && existsSync(bundled)) return [bundled];
  if (process.platform === 'win32' && !explicit) {
    // npm's codex.cmd cannot be spawned without cmd.exe. Use its JS entry
    // directly to preserve arbitrary prompt characters.
    const paths =
      spawnSync('where.exe', ['codex'], { encoding: 'utf8', windowsHide: true }).stdout ?? '';
    for (const path of paths.trim().split(/\r?\n/).filter(Boolean)) {
      if (/\.exe$/i.test(path)) return [path];
      const js = join(dirname(path), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (existsSync(js)) return [process.execPath, js];
    }
    return;
  }
  const path = explicit || 'codex';
  const result = spawnSync(path, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  if (!explicit && result.error?.code === 'ENOENT') return;
  if (result.status !== 0) throw Error('无法启动本机 Codex CLI，请检查 CODEXDT_CODEX_PATH');
  return [path];
}

export function nativeChat(service, v, [file, ...prefix]) {
  return new Promise((resolve, reject) => {
    const secret = () => randomBytes(32).toString('hex');
    const token = secret(),
      capability = secret();
    const env = { ...process.env };
    delete env.CCDT_TOKEN;
    const tools = join(dirname(file), '..', 'codex-path');
    if (existsSync(tools)) env.PATH = tools + (process.platform === 'win32' ? ';' : ':') + env.PATH;
    if (process.platform === 'win32') {
      const pwsh = fileURLToPath(new URL('./vendor/pwsh/', import.meta.url));
      if (existsSync(pwsh)) env.PATH = pwsh + ';' + env.PATH;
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
    const timeout = setTimeout(() => finish(1, 'Codex 客户端启动超时'), 60000);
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
      for (const child of [tui, executor]) {
        if (child && child.exitCode === null) {
          child.kill();
          const kill = setTimeout(() => child.kill('SIGKILL'), 2000).unref();
          child.once('close', () => clearTimeout(kill));
        }
      }
      if (message) reject(Error(message));
      else resolve(code);
    }
    function lost() {
      finish(1, '隧道已断开，使用 codexdt -c 续聊');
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
    function forward(lane, ws) {
      ws.on('message', (raw, binary) => {
        if (done) return;
        if (lane === 'executor') return transmit(lane, raw, binary);
        try {
          project.fromUi(JSON.parse(raw.toString())).catch((e) => finish(1, e.message));
        } catch (e) {
          finish(1, e.message);
        }
      });
      ws.on('error', () => finish(1, 'Codex 本机通道异常'));
    }
    const receive = receiver((lane, data, binary) => {
      if (lane === 'rpc')
        project.fromHost(JSON.parse(data.toString())).catch((e) => finish(1, e.message));
      else if (local?.readyState === WebSocket.OPEN) local.send(data, { binary });
      else finish(1, '客户端执行器离线');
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
      if (m.thread && !/^[0-9a-f-]{36}$/i.test(m.thread)) return finish(1, '无效的 Codex 会话');
      console.error('Codex 会话 ' + m.id + (v.yolo ? ' · YOLO 已开启' : ''));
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
      executor.once('exit', () => finish(1, '请升级客户端 Codex CLI，或使用 --line'));
      createInterface({ input: executor.stdout }).once('line', (url) => {
        if (done) return;
        if (!/^ws:\/\/127\.0\.0\.1:\d+$/.test(url)) return finish(1, '无效的本机执行端口');
        local = new WebSocket(url, { headers: { Authorization: 'Bearer ' + capability } });
        forward('executor', local);
        local.once('close', () => finish(1, '客户端执行器已断开'));
        local.once('open', () =>
          service.send({
            type: 'codex',
            action: 'native',
            cwd: process.cwd(),
            windows: process.platform === 'win32',
            resume: v.continue ? 'latest' : v.resume,
            yolo: v.yolo,
          }),
        );
      });
    });
  });
}
