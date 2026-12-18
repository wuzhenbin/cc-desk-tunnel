import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync, readFileSync, copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The app-server / executor protocol is experimental. Pin the pair shipped to
// our two target clients. Other systems can use a Codex on PATH.
const version = '0.175.0';
const integrity = {
  'win32-x64':
    'm5YCGmkfS6hGCmeuibojoIjSPfpklLeiCsp3JVXtq4+dshlMAc1cX+jJ1SNVet5hSCNvO1/GantvXjbJazZJPQ==',
  'darwin-arm64':
    '+v4q0Nr+JAyyqrJGOcQGmJ64Tqcg7FK7bw2XnMNQQ6AGRxwaMUuXi4p9HUjfuC9C31ddnGrfVuiYftQq/QEQ1g==',
};
export async function stageRuntime(stage, system) {
  if (!integrity[system]) return;
  const root = fileURLToPath(new URL('../', import.meta.url));
  const cache = join(root, '.local', 'codex-runtime');
  const archive = join(cache, 'openai-codex-' + version + '-' + system + '.tgz');
  const target = join(stage, 'vendor', 'codex');
  mkdirSync(cache, { recursive: true });
  mkdirSync(target, { recursive: true });
  const response = existsSync(archive)
    ? null
    : await fetch(
        'https://registry.npmjs.org/@openai/codex/-/codex-' + version + '-' + system + '.tgz',
      );
  if (response && !response.ok) throw Error('Codex runtime download failed: ' + response.status);
  const bytes = response ? Buffer.from(await response.arrayBuffer()) : readFileSync(archive);
  if (createHash('sha512').update(bytes).digest('base64') !== integrity[system])
    throw Error('Invalid Codex runtime checksum');
  if (response) writeFileSync(archive, bytes);
  execFileSync('tar', ['-xzf', archive, '-C', target, '--strip-components=3', 'package/vendor']);
  copyFileSync(join(root, 'LICENSE'), join(target, 'LICENSE'));
  writeFileSync(
    join(target, 'NOTICE.txt'),
    'OpenAI Codex CLI ' + version + ' (Apache-2.0)\nhttps://github.com/openai/codex\n',
  );
}
