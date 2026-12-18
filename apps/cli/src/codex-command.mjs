import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

function inspect(command) {
  const [file, ...prefix] = command;
  const result = spawnSync(file, [...prefix, '--version'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  const version = /^codex-cli\s+(\S+)\s*$/.exec(result.stdout ?? '')?.[1];
  if (result.status === 0 && version) return { command, version };
}

function* onPath() {
  if (process.platform !== 'win32') {
    yield ['codex'];
    return;
  }
  // Run npm's JS entry directly so cmd.exe never interprets prompt characters.
  const paths = spawnSync('where.exe', ['$PATH:codex'], {
    encoding: 'utf8',
    windowsHide: true,
  }).stdout;
  for (const path of (paths ?? '').trim().split(/\r?\n/).filter(Boolean)) {
    if (/\.exe$/i.test(path)) yield [path];
    if (/\.cmd$/i.test(path)) {
      const js = join(dirname(path), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (existsSync(js)) yield [process.execPath, js];
    }
  }
}

export function localCodex() {
  const explicit = process.env.CODEXDT_CODEX_PATH;
  if (explicit) {
    const codex = inspect([explicit]);
    if (!codex) throw Error('无法启动本机 Codex CLI，请检查 CODEXDT_CODEX_PATH');
    return codex;
  }
  for (const command of onPath()) {
    const codex = inspect(command);
    if (codex) return codex;
  }
  const binary = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const bundled = fileURLToPath(new URL('./vendor/codex/bin/' + binary, import.meta.url));
  if (existsSync(bundled)) {
    const codex = inspect([bundled]);
    if (!codex) throw Error('无法启动安装包内的 Codex CLI');
    return codex;
  }
}
