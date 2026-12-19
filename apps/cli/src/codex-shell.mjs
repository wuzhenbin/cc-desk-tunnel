import { spawn } from 'node:child_process';
import { components } from './runtime.mjs';

// As ccdt's device-pwsh (apps/server/src/tunnel.ts): the script is read whole from standard input (no command-line
// length limit), the console is switched to UTF-8 so programs writing in its code page (GBK on a Chinese Windows)
// come back readable, and a native program's own exit code is kept.
const SCRIPT_FROM_STDIN =
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Console]::InputEncoding;' +
  '$PSStyle.OutputRendering=[Management.Automation.OutputRendering]::PlainText;$s=[Console]::In.ReadToEnd();' +
  '$global:LASTEXITCODE=$null;& ([scriptblock]::Create($s));if($null -ne $LASTEXITCODE){exit $LASTEXITCODE};exit [int](-not $?)';

// Even escaped control characters must fit in a 256 KiB tunnel frame.
export function execute(command, signal) {
  signal.throwIfAborted();
  const windows = process.platform === 'win32';
  const shell = windows ? components().powershell : '/bin/sh';
  const args = windows
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SCRIPT_FROM_STDIN]
    : ['-c', command];
  const env = { ...process.env };
  delete env.CCDT_TOKEN;
  return new Promise((resolve) => {
    const child = spawn(shell, args, {
      env,
      detached: !windows,
      windowsHide: true,
      stdio: [windows ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    if (windows) child.stdin.on('error', () => {}).end(command);
    let text = '',
      failed = '';
    function kill() {
      if (!child.pid) return;
      if (windows)
        spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        }).on('error', () => child.kill());
      else
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill();
        }
    }
    const timer = setTimeout(() => {
      failed = 'Timed out after 5 minutes';
      kill();
    }, 300000);
    signal.addEventListener('abort', kill, { once: true });
    child.once('error', (e) => {
      failed = e.message;
    });
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding('utf8').on('data', (chunk) => {
        if (text.length < 40000) text += chunk.slice(0, 40000 - text.length);
      });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      resolve({
        success: !failed && code === 0,
        text: [
          failed || 'Exit code: ' + code,
          text,
          text.length === 40000 ? '[truncated]' : '',
        ].join('\n'),
      });
    });
  });
}
