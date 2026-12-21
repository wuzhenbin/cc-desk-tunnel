import { RESTORE } from './terminal.mjs';
import { clipboardWatcher } from './clipboard.mjs';
import { safeId } from './codex-native.mjs';
import { execute } from './codex-shell.mjs';
import { MAX_FRAME_BYTES } from '@cc-desk-tunnel/protocol';
import { currentLanguage, t } from './i18n.mjs';

export async function hostedChat(
  service,
  options,
  input = process.stdin,
  output = process.stdout,
  copied = clipboardWatcher(),
) {
  const commands = new Map();
  const { promise, resolve, reject } = Promise.withResolvers();
  let opened = false;
  let ending = false;
  let wroteScreen = false;
  let approval;
  const buffered = [];
  const send = (action, payload) => {
    if (!ending && !service.ended) service.send({ type: 'codex', action, ...payload });
  };
  const size = () => ({
    cols: Math.min(400, Math.max(20, output.columns || 80)),
    rows: Math.min(160, Math.max(5, output.rows || 24)),
  });
  const type = (text) => {
    if (!opened) return;
    if (approval) {
      if (/^[yn\r\x03\x1b]$/i.test(text)) {
        const message = approval;
        endApproval();
        if (/^y$/i.test(text)) run(message);
        else
          send('result', {
            id: message.id,
            success: false,
            text: 'User denied this command. Do not retry.',
          });
      }
      return;
    }
    for (let offset = 0; offset < text.length; offset += 8192)
      send('input', { text: text.slice(offset, offset + 8192) });
  };
  const resize = () => {
    if (opened) send('resize', size());
  };
  const lost = () => reject(Error(t('cli:codex.tunnelLost')));
  const stop = () => resolve(130);
  const outputError = (error) => reject(error);
  function screen(message) {
    wroteScreen = true;
    output.write(copied(message.text), (error) => {
      if (error) reject(error);
      else send('ack', { bytes: message.bytes });
    });
  }
  function endApproval() {
    approval = undefined;
    output.write('\r\x1b[2K');
    for (const message of buffered.splice(0)) screen(message);
  }
  function run(message) {
    const controller = new AbortController();
    commands.set(message.id, controller);
    void execute(message.command, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) send('result', { id: message.id, ...result });
      })
      .catch(reject)
      .finally(() => commands.delete(message.id));
  }
  function receive(message) {
    if (message.type !== 'codex' || ending) return;
    switch (message.action) {
      case 'ready':
        opened = true;
        console.error(
          t(options.yolo ? 'cli:codex.sessionYolo' : 'cli:codex.session', {
            id: safeId(message.id),
          }),
        );
        resize();
        break;
      case 'screen':
        if (approval) buffered.push(message);
        else screen(message);
        break;
      case 'command': {
        if (approval || commands.size || !message.id || !message.command) return;
        if (options.yolo) run(message);
        else {
          approval = message;
          const command = JSON.stringify(message.command).replace(
            /[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
            (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
          );
          output.write(`\r\n$ ${command}\r\n${t('cli:codex.allowCommand')}`);
        }
        break;
      }
      case 'interrupt':
        if (approval?.id === message.id) endApproval();
        commands.get(message.id)?.abort();
        commands.delete(message.id);
        break;
      case 'exit':
        resolve(message.code ?? 1);
        break;
      case 'error':
        reject(Error(message.message));
    }
  }
  const wasRaw = input.isRaw;
  service.on('message', receive);
  service.once('end', lost);
  output.on('resize', resize);
  output.on('error', outputError);
  input.once('end', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (service.ended) lost();
    else {
      input.setRawMode?.(true);
      input.setEncoding('utf8');
      input.on('data', type);
      input.resume();
      const start = {
        cwd: process.cwd(),
        language: currentLanguage(),
        windows: process.platform === 'win32',
        resume: options.continue ? 'latest' : options.resume,
        model: options.model,
        prompt: options.prompt,
        yolo: options.yolo,
        ...size(),
      };
      if (Buffer.byteLength(JSON.stringify(start)) > MAX_FRAME_BYTES - 64)
        throw Error(t('cli:codex.firstMessageTooLarge'));
      send('terminal', start);
    }
    return await promise;
  } finally {
    ending = true;
    for (const controller of commands.values()) controller.abort();
    service.off('message', receive);
    service.off('end', lost);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    output.off('resize', resize);
    output.off('error', outputError);
    input.off('end', stop);
    input.off('data', type);
    input.setRawMode?.(!!wasRaw);
    input.pause();
    if (wroteScreen && !output.destroyed) output.write(RESTORE);
  }
}
