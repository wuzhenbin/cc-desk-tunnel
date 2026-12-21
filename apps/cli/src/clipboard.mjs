import { spawn } from 'node:child_process';

// A full-screen program on the service (Claude Code, the Codex TUI) copies what is selected in it, or what /copy
// picks, by sending OSC 52 to the terminal: ESC ] 52 ; <selection> ; <base64> BEL (or ST). Windows Terminal puts that
// on the clipboard itself; Terminal.app does not know it, and iTerm2 leaves it off unless allowed in its settings. On
// a Mac the text goes on the clipboard here, with pbcopy; the sequence still goes on to the terminal, which may take
// it as well. Not when ccdt itself runs in an SSH session: the clipboard here would be that of the wrong computer,
// and the terminal at the other end of it is the one to take the sequence.
const START = '\x1b]52;';
// The longest copy kept: a sequence longer than that is let go of.
const LIMIT = 8 * 1024 * 1024;

export function pbcopy(text) {
  try {
    const child = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => {});
    child.stdin.on('error', () => {}).end(text);
  } catch {}
}

export function copiesHere({ platform = process.platform, env = process.env } = {}) {
  return platform === 'darwin' && !env.SSH_CONNECTION && !env.SSH_TTY && !env.SSH_CLIENT;
}

// What the output written to the terminal copies, given to `copy`, across however the output is cut into pieces.
// Returns a function taking each piece and returning it unchanged; without `copy` (none on this system) it does nothing.
export function clipboardWatcher(copy = copiesHere() ? pbcopy : undefined) {
  if (!copy) return (text) => text;
  let inside = null;
  let tail = '';
  const done = (body) => {
    const separator = body.indexOf(';');
    const data = separator === -1 ? '' : body.slice(separator + 1);
    // `?` asks what is on the clipboard, which is not answered here.
    if (!data || data === '?') return;
    copy(Buffer.from(data, 'base64').toString('utf8'));
  };
  return (text) => {
    let data = String(text);
    if (inside === null) {
      data = tail + data;
      tail = '';
    }
    let at = 0;
    while (at < data.length) {
      if (inside === null) {
        const start = data.indexOf(START, at);
        if (start === -1) {
          // The start of one, cut off at the end of this piece.
          const escape = data.lastIndexOf('\x1b');
          if (escape >= at && START.startsWith(data.slice(escape))) tail = data.slice(escape);
          break;
        }
        inside = '';
        at = start + START.length;
        continue;
      }
      // ST cut in two: its ESC ended the last piece.
      if (at === 0 && inside.endsWith('\x1b') && data[0] === '\\') {
        done(inside.slice(0, -1));
        inside = null;
        at = 1;
        continue;
      }
      const bell = data.indexOf('\x07', at);
      const st = data.indexOf('\x1b\\', at);
      const end = bell === -1 ? st : st === -1 ? bell : Math.min(bell, st);
      if (end === -1) {
        inside += data.slice(at);
        if (inside.length > LIMIT) inside = null;
        break;
      }
      done(inside + data.slice(at, end));
      inside = null;
      at = end + (end === bell ? 1 : 2);
    }
    return text;
  };
}
