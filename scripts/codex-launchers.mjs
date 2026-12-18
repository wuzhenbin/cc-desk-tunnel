import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function stageCodex(stage, windows) {
  const launchers = windows ? ['ccdt.cmd', 'ccdt'] : ['bin/ccdt'];
  for (const name of launchers) {
    const source = readFileSync(join(stage, name), 'utf8');
    const target = join(stage, name.replace('ccdt', 'codexdt'));
    const launcher = source.replace(/ (%\*|"\$@")/, ' --codexdt $1');
    if (launcher === source) throw Error('Unrecognized ccdt launcher: ' + name);
    writeFileSync(target, launcher, { mode: 0o755 });
  }
}
