import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync, readFileSync, copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const registry = 'https://registry.npmjs.org';
const metadataUrl = `${registry}/@openai%2fcodex`;

async function metadata(tag) {
  const response = await fetch(`${metadataUrl}/${encodeURIComponent(tag)}`);
  if (!response.ok) throw Error(`Codex npm metadata for ${tag}: HTTP ${response.status}`);
  return response.json();
}

export async function stageRuntime(stage, system) {
  const version = process.env.CODEXDT_RUNTIME_VERSION ?? '0.179.0';
  if (!/^\d+\.\d+\.\d+(?:-[\da-z]+(?:[.-][\da-z]+)*)?$/i.test(version))
    throw Error(`Invalid Codex runtime version: ${version}`);
  const variant = `${version}-${system}`;
  const release = await metadata(variant);
  const integrity = release.dist?.integrity;
  if (release.version !== variant || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(integrity ?? ''))
    throw Error(`Missing Codex npm SHA-512 integrity for ${variant}`);
  const root = fileURLToPath(new URL('../', import.meta.url));
  const cache = join(root, '.local', 'codex-runtime');
  const archive = join(cache, 'openai-codex-' + version + '-' + system + '.tgz');
  const target = join(stage, 'vendor', 'codex');
  mkdirSync(cache, { recursive: true });
  mkdirSync(target, { recursive: true });
  const response = existsSync(archive)
    ? null
    : await fetch(`${registry}/@openai/codex/-/codex-${variant}.tgz`);
  if (response && !response.ok) throw Error('Codex runtime download failed: ' + response.status);
  const bytes = response ? Buffer.from(await response.arrayBuffer()) : readFileSync(archive);
  if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== integrity)
    throw Error('Invalid Codex runtime checksum');
  if (response) writeFileSync(archive, bytes);
  // The system's own tar: Git Bash's GNU tar would read C:\ in the path as a remote host.
  const tar =
    process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
  execFileSync(tar, ['-xzf', archive, '-C', target, '--strip-components=3', 'package/vendor']);
  const binary = system.startsWith('win32-') ? 'codex.exe' : 'codex';
  if (!existsSync(join(target, 'bin', binary)))
    throw Error(`Missing Codex executable in npm package for ${variant}`);
  copyFileSync(join(root, 'LICENSE'), join(target, 'LICENSE'));
  writeFileSync(
    join(target, 'NOTICE.txt'),
    'OpenAI Codex CLI ' + version + ' (Apache-2.0)\nhttps://github.com/openai/codex\n',
  );
}
