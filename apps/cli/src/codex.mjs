import { localCodex } from './codex-command.mjs';
import { nativeChat } from './codex-native.mjs';
import { hostedChat } from './codex-terminal.mjs';
import { MAX_FRAME_BYTES } from '@cc-desk-tunnel/protocol';
import { on } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { Config } from './config.mjs';
import { main, signIn } from './main.mjs';
import { useLanguage, failureText, t, currentLanguage } from './i18n.mjs';
import { version } from './runtime.mjs';
import { permissionMode } from './permissions.mjs';
import { execute } from './codex-shell.mjs';
import { serveCodexAcp } from './codex-acp.mjs';

const help = () => t('cli:codex.help');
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
      legacy: { type: 'boolean' },
      image: { type: 'string', short: 'i', multiple: true },
      model: { type: 'string', short: 'm' },
      continue: { type: 'boolean', short: 'c' },
      resume: { type: 'string', short: 'r' },
      print: { type: 'boolean', short: 'p' },
      'output-format': { type: 'string' },
      server: { type: 'string' },
      select: { type: 'boolean', short: 's' },
      yolo: { type: 'boolean' },
      'no-yolo': { type: 'boolean' },
      'permission-mode': { type: 'string' },
      'dangerously-skip-permissions': { type: 'boolean' },
      'dangerously-bypass-approvals-and-sandbox': { type: 'boolean' },
    },
  });
  if (v.continue && v.resume !== undefined) throw Error(t('cli:codex.continueAndResume'));
  if (v.line && v.native) throw Error(t('cli:codex.lineAndNative'));
  if (v.resume !== undefined && !v.resume.trim()) throw Error(t('cli:codex.noSessionId'));
  if (!v.print && positionals.length) v.prompt = positionals.join(' ');
  v.print = v.print ? positionals.join(' ').trim() : undefined;
  if (v.print === '') throw Error(t('cli:codex.noTask'));
  v.yolo ||= v['dangerously-bypass-approvals-and-sandbox'];
  const mode = permissionMode(v);
  if (mode !== undefined && !['default', 'bypassPermissions'].includes(mode))
    throw Error(t('cli:codex.permissionModes'));
  if (v['no-yolo'] && mode === 'bypassPermissions') throw Error(t('cli:codex.yoloConflict'));
  return { ...v, yolo: !v['no-yolo'] && mode !== 'default' };
}

// The ccdt command a codexdt one is, where the service has Codex sessions (`ready.agents`): a Codex session of the
// service's, which every client shows, in place of the Codex channel of old. codexdt asks about nothing by default
// (YOLO), and keeps doing so; --no-yolo asks about every command.
export function sessionArgs(values) {
  const base = ['--agent', 'codex'];
  if (values.server) base.push('--server', values.server);
  if (values.select) base.push('-s');
  base.push(...(values.yolo ? ['--yolo'] : ['--permission-mode', 'default']));
  if (values.model) base.push('--model', values.model);
  if (values.print !== undefined)
    return [
      '-p',
      ...(values.continue ? ['-c'] : []),
      ...(values.resume ? ['-r', values.resume] : []),
      ...(values['output-format'] ? ['--output-format', values['output-format']] : []),
      ...base,
      values.print,
    ];
  if (values.resume) return ['open', values.resume, ...base];
  return [
    // Without -c a new session, as codexdt always started one; with it, this folder's latest Codex session.
    ...(values.continue ? [] : ['new']),
    ...base,
    ...(values.prompt ? ['--message', values.prompt] : []),
  ];
}
// Whether codexdt goes through the service's sessions: everything but the modes of the Codex channel of old, which
// the client runs (--native, --line, an image of this computer's) or --legacy asks for.
export const throughSessions = (values, service) =>
  !values.line &&
  !values.native &&
  !values.image &&
  !values.legacy &&
  !!service.agents?.includes('codex');

async function chat(service, v) {
  if (!service.codex) throw Error(t('cli:codex.notEnabled'));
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
      throw Error(t('cli:codex.frameTooLarge'));
    service.send(frame);
  };
  const messages = on(service, 'message', { signal });
  let working = false;
  try {
    if (service.ended) throw Error(t('cli:codex.offline'));
    if (v.yolo) console.error(t('cli:codex.yoloOn'));
    send('open', {
      cwd: process.cwd(),
      language: currentLanguage(),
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
              (await input.question(t('cli:codex.runUnsandboxed'), { signal })).trim(),
            ));
        const result = allowed
          ? await execute(m.command, signal)
          : { success: false, text: 'User denied this command. Do not retry.' };
        signal.throwIfAborted();
        send('result', { id: m.id, ...result });
      }
      if (m.action === 'ready' || m.action === 'done') {
        if (m.action === 'ready') console.error(t('cli:codex.session', { id: clean(m.id) }));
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
    if (status === 1) console.error(t('cli:codex.tunnelLostStopped'));
    return status;
  } finally {
    service.off('end', lost);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    input?.close();
    controller.abort();
  }
}

// ccdt's own commands; as a bare first word they are no task for Codex.
const CCDT_ONLY = new Set(
  'account answer config deny devices forward mcp memory online open sessions status tell upgrade usage wait'.split(
    ' ',
  ),
);
const VALUED = new Set([
  '-i',
  '--image',
  '-m',
  '--model',
  '-r',
  '--resume',
  '--server',
  '--permission-mode',
]);
// Where the first word is that is not an option or an option's value, unless -p makes every word the task.
function firstAt(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-p' || a === '--print' || a === '--') return -1;
    if (VALUED.has(a)) i++;
    else if (!a.startsWith('-')) return i;
  }
  return -1;
}
export const firstWord = (args) => args[firstAt(args)];

// `codexdt acp`: the options that choose the service and whether commands are asked about; the client says the rest.
async function acp(args) {
  const rest = args.toSpliced(firstAt(args), 1);
  const values = parseCodex(rest);
  if (
    values.prompt ||
    values.print !== undefined ||
    values.continue ||
    values.resume !== undefined ||
    values.image ||
    values.native ||
    values.line ||
    values.model
  )
    throw Error(t('cli:codex.acp.options'));
  const config = new Config();
  useLanguage(config.language);
  // A service with Codex sessions serves ACP as ccdt does, a Codex session for each of the client's.
  if (!values.legacy) {
    const service = await signIn(config, values, true, false);
    const sessions = !!service.agents?.includes('codex');
    await service.close();
    if (sessions)
      return await main([
        'acp',
        '--agent',
        'codex',
        ...(values.server ? ['--server', values.server] : []),
      ]);
  }
  return await serveCodexAcp({
    connect: () => signIn(config, values, true, false),
    yolo: values.yolo,
    version,
  });
}

export async function codexMain(args) {
  try {
    const command = firstWord(args);
    if (['login', 'logout', 'server'].includes(command)) return await main(args);
    if (command === 'acp') return await acp(args);
    if (CCDT_ONLY.has(command)) throw Error(t('cli:codex.ccdtCommand', { command }));
    if (['help', '--help', '-h'].includes(args[0])) {
      console.log(help());
      return 0;
    }
    if (args[0] === '--version') {
      console.log('codexdt ' + version);
      return 0;
    }
    if (args[0] === '--codex-version') {
      const codex = localCodex();
      if (!codex) throw Error(t('cli:codex.noProjectCodex'));
      console.log('codex-cli ' + codex.version);
      return 0;
    }
    const values = parseCodex(args);
    if (!values.print && (!process.stdin.isTTY || !process.stderr.isTTY))
      throw Error(t('cli:codex.needsTerminal'));
    const config = new Config();
    useLanguage(config.language);
    const service = await signIn(config, values, true, false);
    // The service's Codex sessions: ccdt does the rest, with its own connection.
    if (throughSessions(values, service)) {
      await service.close();
      return await main(sessionArgs(values));
    }
    try {
      if (
        !values.line &&
        !values.native &&
        !values.image &&
        service.codexTerminal &&
        !values.print
      ) {
        if (!process.stdout.isTTY) throw Error(t('cli:codex.fullScreenTerminal'));
        return await hostedChat(service, values);
      }
      if (
        !values.line &&
        (values.native || values.image || !service.codexTerminal) &&
        service.codex === 2
      ) {
        let codex;
        try {
          codex = localCodex();
        } catch (e) {
          // Only a mode that needs the client's Codex fails for it; otherwise line mode still works.
          if (values.native || values.image) throw e;
          console.error(e.message);
        }
        if (codex) return await nativeChat(service, values, codex.command);
        if (values.native || values.image) throw Error(t('cli:codex.noProjectCodex'));
        console.error(t('cli:codex.noProjectCodexLine'));
      }
      if (values.prompt) throw Error(t('cli:codex.linePrint'));
      if (values.image) throw Error(t('cli:codex.imageNative'));
      if (values.native) throw Error(t('cli:codex.noNative'));
      if (values.model && !service.codexTerminal) throw Error(t('cli:codex.modelNative'));
      return await chat(service, values);
    } finally {
      await service.close();
    }
  } catch (e) {
    console.error(clean(failureText(e)));
    return 1;
  }
}
