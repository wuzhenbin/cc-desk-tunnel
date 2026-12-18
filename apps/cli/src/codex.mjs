import { localCodex } from './codex-command.mjs';
import { nativeChat } from './codex-native.mjs';
import { hostedChat } from './codex-terminal.mjs';
import { MAX_FRAME_BYTES } from '@cc-desk-tunnel/protocol';
import { on } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { Config } from './config.mjs';
import { main, signIn } from './main.mjs';
import { useLanguage, failureText } from './i18n.mjs';
import { version } from './runtime.mjs';
import { permissionMode } from './permissions.mjs';
import { execute } from './codex-shell.mjs';

const help = `codexdt login [隧道登录参数]
codexdt [-c | -r <Codex 隧道会话 ID>] [--server <服务名>] [--yolo | --no-yolo] [-p "任务"]
  默认转发服务端官方 Codex TUI。--native 启动本机 TUI，--line 使用行式终端
  --codex-version 显示客户端原生模式（--native、-i）选用的项目 Codex CLI 版本
                  默认全屏模式的服务端 Codex 版本见界面标题
  -i, --image     附加客户端图片，可重复使用
  -m, --model     指定原生模式模型
  -c, --continue  继续此设备当前目录的最近会话
  -r, --resume    恢复指定会话（隧道 ID 或本项目的 Codex 线程 ID）
  -p, --print     输出最终回答并退出
  --yolo, --dangerously-skip-permissions, --dangerously-bypass-approvals-and-sandbox
                  默认开启。允许命令以客户端用户身份执行，无沙箱，无需审批
  --no-yolo, --permission-mode default
                  默认和行式模式逐条确认，--native 使用只读沙箱并按需审批
  /exit 或 Ctrl+C 退出`;
const clean = (s) =>
  String(s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '�');

export function parseCodex(args) {
  // Match ccdt's -p --yolo "prompt" as well as --yolo -p "prompt".
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      line: { type: 'boolean' },
      native: { type: 'boolean' },
      image: { type: 'string', short: 'i', multiple: true },
      model: { type: 'string', short: 'm' },
      continue: { type: 'boolean', short: 'c' },
      resume: { type: 'string', short: 'r' },
      print: { type: 'boolean', short: 'p' },
      server: { type: 'string' },
      select: { type: 'boolean', short: 's' },
      yolo: { type: 'boolean' },
      'no-yolo': { type: 'boolean' },
      'permission-mode': { type: 'string' },
      'dangerously-skip-permissions': { type: 'boolean' },
      'dangerously-bypass-approvals-and-sandbox': { type: 'boolean' },
    },
  });
  if (v.continue && v.resume !== undefined) throw Error('-c 与 -r 不能同时使用');
  if (v.line && v.native) throw Error('--line 与 --native 不能同时使用');
  if (v.resume !== undefined && !v.resume.trim()) throw Error('缺少会话 ID');
  if (!v.print && positionals.length) v.prompt = positionals.join(' ');
  v.print = v.print ? positionals.join(' ').trim() : undefined;
  if (v.print === '') throw Error('缺少任务内容');
  v.yolo ||= v['dangerously-bypass-approvals-and-sandbox'];
  const mode = permissionMode(v);
  if (mode !== undefined && !['default', 'bypassPermissions'].includes(mode))
    throw Error('仅支持 default 和 bypassPermissions');
  if (v['no-yolo'] && mode === 'bypassPermissions') throw Error('--no-yolo 与跳过审批参数冲突');
  return { ...v, yolo: !v['no-yolo'] && mode !== 'default' };
}

async function chat(service, v) {
  if (!service.codex) throw Error('服务端未启用 codexdt，请升级并配置 PROXY_CODEX_PATH');
  const controller = new AbortController();
  const { signal } = controller;
  let status = 0;
  const interrupt = () => {
    status = 130;
    controller.abort();
  };
  const lost = () => {
    status = 1;
    controller.abort();
  };
  const input =
    process.stdin.isTTY && process.stderr.isTTY
      ? createInterface({ input: process.stdin, output: process.stderr })
      : null;
  input?.on('SIGINT', interrupt);
  input?.on('close', () => controller.abort());
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  service.once('end', lost);
  const send = (action, data) => {
    const frame = { type: 'codex', action, ...data };
    if (Buffer.byteLength(JSON.stringify(frame)) > MAX_FRAME_BYTES)
      throw Error('内容超过隧道单帧上限，请拆分任务');
    service.send(frame);
  };
  const messages = on(service, 'message', { signal });
  let working = false;
  try {
    if (service.ended) throw Error('设备已离线');
    if (v.yolo) console.error('YOLO 已开启，命令将在客户端直接执行。');
    send('open', {
      cwd: process.cwd(),
      windows: process.platform === 'win32',
      resume: v.continue ? 'latest' : v.resume,
      ...(service.codexTerminal ? { model: v.model } : {}),
    });
    for await (const [m] of messages) {
      if (m.type !== 'codex') continue;
      if (m.action === 'error') throw Error(m.message);
      if (m.action === 'progress' && !v.print) console.error(clean(m.text));
      if (m.action === 'command' && working) {
        const shown = JSON.stringify(m.command).replace(
          /[\u202a-\u202e\u2066-\u2069\x7f-\x9f]/gu,
          (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
        );
        console.error('$ ' + shown);
        const allowed =
          v.yolo ||
          (input &&
            /^y(es)?$/i.test(
              (await input.question('以当前用户执行（无沙箱）？ [y/N] ', { signal })).trim(),
            ));
        const result = allowed
          ? await execute(m.command, signal)
          : { success: false, text: 'User denied this command. Do not retry.' };
        signal.throwIfAborted();
        send('result', { id: m.id, ...result });
      }
      if (m.action === 'ready' || m.action === 'done') {
        if (m.action === 'ready') console.error('Codex 会话 ' + clean(m.id));
        else {
          console.log(process.stdout.isTTY ? clean(m.text) : m.text);
          if (v.print) return 0;
        }
        working = false;
        let text = v.print;
        while (!text) text = (await input.question('codex> ', { signal })).trim();
        if (!v.print && text === '/exit') return 0;
        working = true;
        send('prompt', { text });
      }
    }
  } catch (e) {
    if (!signal.aborted) throw e;
    if (status === 1) console.error('隧道连接已断开，已停止客户端执行。使用 codexdt -c 续聊。');
    return status;
  } finally {
    service.off('end', lost);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    input?.close();
    controller.abort();
  }
}

export async function codexMain(args) {
  try {
    if (['login', 'logout', 'server'].includes(args[0])) return await main(args);
    if (['help', '--help', '-h'].includes(args[0])) {
      console.log(help);
      return 0;
    }
    if (args[0] === '--version') {
      console.log('codexdt ' + version);
      return 0;
    }
    if (args[0] === '--codex-version') {
      const codex = localCodex();
      if (!codex) throw Error('缺少项目 Codex CLI，请更新 codexdt 安装包');
      console.log('codex-cli ' + codex.version);
      return 0;
    }
    const values = parseCodex(args);
    if (!values.print && (!process.stdin.isTTY || !process.stderr.isTTY))
      throw Error('请在终端中运行或使用 -p "任务"');
    const config = new Config();
    useLanguage(config.language);
    const service = await signIn(config, values, true, false);
    try {
      if (
        !values.line &&
        !values.native &&
        !values.image &&
        service.codexTerminal &&
        !values.print
      ) {
        if (!process.stdout.isTTY) throw Error('全屏模式需要终端，请使用 --line 或 -p');
        return await hostedChat(service, values);
      }
      if (
        !values.line &&
        (values.native || values.image || !service.codexTerminal) &&
        service.codex === 2
      ) {
        const codex = localCodex();
        if (codex) return await nativeChat(service, values, codex.command);
        if (values.native || values.image) throw Error('缺少项目 Codex CLI，请更新 codexdt 安装包');
        console.error('缺少项目 Codex CLI，使用行式模式。');
      }
      if (values.prompt) throw Error('行式模式请使用 -p "任务"');
      if (values.image) throw Error('-i 需要原生 Codex 模式');
      if (values.native) throw Error('当前服务端不支持原生 Codex 模式');
      if (values.model && !service.codexTerminal)
        throw Error('-m 需要更新服务端或使用原生 Codex 模式');
      return await chat(service, values);
    } finally {
      await service.close();
    }
  } catch (e) {
    console.error(clean(failureText(e)));
    return 1;
  }
}
