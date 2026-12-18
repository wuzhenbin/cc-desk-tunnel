import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

function inspect(file) {
  const result = spawnSync(file, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  const version = /^codex-cli\s+(\S+)\s*$/.exec(result.stdout ?? '')?.[1];
  if (result.status === 0 && version) return { command: [file], version };
}

export function localCodex() {
  const binary = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const bundled = fileURLToPath(new URL('./vendor/codex/bin/' + binary, import.meta.url));
  if (existsSync(bundled)) {
    const codex = inspect(bundled);
    if (!codex) throw Error('无法启动安装包内的 Codex CLI');
    return codex;
  }
  // The same build marker ccdt uses distinguishes installed packages from source checkouts.
  if (typeof __CCDT_VERSION__ === 'string') return;
  const explicit = process.env.CODEXDT_CODEX_PATH;
  if (explicit) {
    const codex = inspect(resolve(explicit));
    if (!codex) throw Error('无法启动指定的 Codex CLI，请检查 CODEXDT_CODEX_PATH');
    return codex;
  }
}
