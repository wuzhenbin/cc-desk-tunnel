import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { phrase, type Words } from '@cc-desk-tunnel/i18n';
import type { ClaudeUses, ClaudeVersions as VersionsState } from '@cc-desk-tunnel/protocol';
import { DomainError, wordsOf } from './errors.ts';

const run = promisify(execFile);
const versionPattern = /^\d+\.\d+\.\d+$/;
type Progress = Pick<VersionsState, 'state' | 'target' | 'detail'>;
// The CLIs whose versions are kept this way: the npm package each is published as, the program it installs, and the
// words that name it.
export type VersionedCli = 'claude' | 'codex';
const CLIS = {
  claude: { package: '@anthropic-ai/claude-code', program: 'claude', uses: 'claude-versions.json' },
  codex: { package: '@openai/codex', program: 'codex', uses: 'codex-versions.json' },
} as const;
type Saying =
  | 'busy'
  | 'noCustom'
  | 'checkFailed'
  | 'unknownLatest'
  | 'installFailed'
  | 'wrongVersion'
  | 'unavailable';
const words = (cli: VersionedCli, key: Saying, values?: Record<string, unknown>) =>
  cli === 'codex'
    ? phrase(`service:codexVersions.${key}`, values as never)
    : phrase(`service:claudeVersions.${key}`, values as never);

export type ClaudeVersionsOptions = {
  // Which CLI: Claude Code unless it says Codex.
  cli?: VersionedCli;
  // Where the custom version is installed: the directory of the programs the service upgrades to, which Claude Code
  // may read and run but not change. Without it there is only the bundled version.
  root?: string;
  // The service's data directory, where the choice of which version runs what is kept.
  dataDir: string;
  // The program the service starts the bundled Claude Code with.
  bundled: string;
  // The program that starts the CLI at a path as the bundled one is started: confined where the kernel allows it.
  launcher?: (path: string) => string;
  // npm, as a command line; and how a program's version is asked. Tests stand in for both.
  npm?: string[];
  versionOf?: (program: string) => Promise<string>;
  publish: (state: VersionsState) => void;
};

// The bundled Claude Code is the one this release was built and tested with. Beside it the user may install one
// other version, any published one, and have conversations or terminals start it instead; the bundled one stays
// as it is to go back to. The service installs the custom version itself, never the CLI, which may not change
// either (see confinement.ts): sessions running go on with the program they started with, and the next ones take the
// version chosen then. A CLI starts its own program again now and then, so a version replaced or uninstalled stays
// until the service starts again, when no session runs it any more.
export class ClaudeVersions {
  private uses: ClaudeUses;
  private custom: string | undefined;
  // The program that starts the custom version.
  private launch: string | undefined;
  private latest: string | undefined;
  private progress: Progress = { state: 'idle' };
  private busy = false;
  private bundledVersion: Promise<string | undefined> | undefined;
  private readonly options: ClaudeVersionsOptions;
  private readonly cli: VersionedCli;
  constructor(options: ClaudeVersionsOptions) {
    this.options = options;
    this.cli = options.cli ?? 'claude';
    this.uses = readUses(this.usesFile());
    const root = options.root;
    if (!root) return;
    let version = '';
    try {
      version = readFileSync(join(root, 'current'), 'utf8').trim();
    } catch {
      // None installed, or uninstalled: what is left goes below.
    }
    if (versionPattern.test(version) && existsSync(this.binary(version))) {
      this.custom = version;
      this.launch = this.launcher(version);
    }
    for (const name of names(root))
      if (name !== 'current' && name !== this.custom)
        rmSync(join(root, name), { recursive: true, force: true });
  }
  // The program a kind of session starts: the custom version where it is chosen and still there.
  executable(use: keyof ClaudeUses) {
    const { custom, launch } = this;
    if (this.uses[use] === 'custom' && custom && launch && existsSync(this.binary(custom)))
      return launch;
    return this.options.bundled;
  }
  async state(): Promise<VersionsState> {
    this.bundledVersion ??= this.versionOf(this.options.bundled).catch(() => undefined);
    const bundled = await this.bundledVersion;
    const custom = this.custom;
    // A choice of the custom version holds only while there is one.
    const uses: ClaudeUses = {
      chat: custom ? this.uses.chat : 'bundled',
      terminal: custom ? this.uses.terminal : 'bundled',
    };
    return {
      available: !!this.options.root,
      ...(bundled && { bundled }),
      ...(custom && { custom }),
      ...(this.latest && { latest: this.latest }),
      uses,
      ...this.progress,
    };
  }
  // Looks up the newest published version.
  async check() {
    if (!this.options.root || this.busy) return;
    this.busy = true;
    this.set({ state: 'checking' });
    try {
      this.latest = await this.newest();
      this.set({ state: 'idle' });
    } catch (error) {
      this.set({
        state: 'failed',
        detail: words(this.cli, 'checkFailed', { reason: reasonOf(error) }),
      });
    } finally {
      this.busy = false;
    }
  }
  // Installs a version, or the newest, as the custom one in place of the one there is. Returns at once; the
  // progress and the outcome are published. The promise is for tests.
  install(wanted: string) {
    const root = this.root();
    if (this.busy) throw new DomainError('claude_versions_busy', words(this.cli, 'busy'));
    this.busy = true;
    this.set({ state: 'installing', ...(wanted !== 'latest' && { target: wanted }) });
    const cache = join(root, '.npm-cache');
    return (async () => {
      let version = wanted;
      let placed: string | undefined;
      try {
        if (wanted === 'latest') {
          version = this.latest = await this.newest();
          this.set({ state: 'installing', target: version });
        }
        // A version replaced since the service started is still there to take back.
        const kept = await this.versionOf(this.binary(version)).catch(() => undefined);
        if (version !== this.custom && kept !== version) {
          // Installed where it stays: npm's links within it are made for that place. It counts only once `current`
          // names it.
          placed = join(root, version);
          mkdirSync(root, { recursive: true });
          await rm(placed, { recursive: true, force: true });
          await this.npm([
            'install',
            '--global',
            '--prefix',
            placed,
            '--cache',
            cache,
            '--no-audit',
            '--no-fund',
            '--no-update-notifier',
            '--loglevel=error',
            `${CLIS[this.cli].package}@${version}`,
          ]);
          const found = await this.versionOf(this.binary(version));
          if (found !== version)
            throw new DomainError(
              'claude_install_failed',
              words(this.cli, 'wrongVersion', { version, found: found || '?' }),
            );
        }
        if (version !== this.custom) {
          await writeFile(join(root, 'current.new'), `${version}\n`);
          await rename(join(root, 'current.new'), join(root, 'current'));
          placed = undefined;
          this.custom = version;
          this.launch = this.launcher(version);
        }
        this.set({ state: 'idle' });
      } catch (error) {
        if (placed) await rm(placed, { recursive: true, force: true }).catch(() => undefined);
        this.set({
          state: 'failed',
          detail: words(this.cli, 'installFailed', { version, reason: reasonOf(error) }),
        });
      } finally {
        await rm(cache, { recursive: true, force: true }).catch(() => undefined);
        this.busy = false;
      }
    })();
  }
  // Removes the custom version; what chose it starts the bundled one again.
  async remove() {
    const root = this.root();
    if (this.busy) throw new DomainError('claude_versions_busy', words(this.cli, 'busy'));
    const version = this.custom;
    if (!version) return;
    this.busy = true;
    try {
      this.custom = this.launch = undefined;
      await rm(join(root, 'current'), { force: true });
      this.save({ chat: 'bundled', terminal: 'bundled' });
      this.set({ state: 'idle' });
    } finally {
      this.busy = false;
    }
  }
  use(change: Partial<ClaudeUses>) {
    if (!this.custom && Object.values(change).includes('custom'))
      throw new DomainError('claude_custom_missing', words(this.cli, 'noCustom'));
    this.save({ ...this.uses, ...change });
    this.publish();
  }
  private root() {
    const root = this.options.root;
    if (!root) throw new DomainError('claude_versions_unavailable', words(this.cli, 'unavailable'));
    return root;
  }
  private binary(version: string) {
    return join(this.options.root!, version, 'bin', CLIS[this.cli].program);
  }
  private launcher(version: string) {
    const path = this.binary(version);
    return this.options.launcher ? this.options.launcher(path) : path;
  }
  private save(uses: ClaudeUses) {
    this.uses = uses;
    const file = this.usesFile();
    writeFileSync(`${file}.new`, JSON.stringify(uses, null, 2) + '\n', { mode: 0o600 });
    renameSync(`${file}.new`, file);
  }
  private usesFile() {
    return join(this.options.dataDir, CLIS[this.cli].uses);
  }
  private set(progress: Progress) {
    this.progress = progress;
    this.publish();
  }
  private publish() {
    void this.state().then(this.options.publish);
  }
  private async newest() {
    const { stdout } = await this.npm([
      'view',
      '--no-update-notifier',
      `${CLIS[this.cli].package}@latest`,
      'version',
    ]);
    const version = stdout.trim();
    if (!versionPattern.test(version))
      throw new DomainError(
        'claude_check_failed',
        words(this.cli, 'unknownLatest', { found: version.slice(0, 40) }),
      );
    return version;
  }
  private npm(args: string[]) {
    const [command = 'npm', ...before] = this.options.npm ?? ['npm'];
    return run(command, [...before, ...args], { timeout: 900_000, maxBuffer: 16 << 20 });
  }
  // "2.1.321 (Claude Code)" names 2.1.321, "codex-cli 0.179.0" 0.179.0.
  private async versionOf(program: string) {
    const said = this.options.versionOf
      ? await this.options.versionOf(program)
      : (await run(program, ['--version'], { timeout: 30_000 })).stdout;
    return said
      .trim()
      .split(/\s+/)
      .find((word) => versionPattern.test(word));
  }
}

function names(directory: string) {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

function readUses(file: string): ClaudeUses {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Partial<ClaudeUses>;
    return {
      chat: saved.chat === 'custom' ? 'custom' : 'bundled',
      terminal: saved.terminal === 'custom' ? 'custom' : 'bundled',
    };
  } catch {
    return { chat: 'bundled', terminal: 'bundled' };
  }
}

// What npm said went wrong, rather than where its log is.
function reasonOf(error: unknown): Words {
  const stderr = (error as { stderr?: string }).stderr ?? '';
  const said = stderr
    .split('\n')
    .filter((line) => /^npm (error|ERR!)/.test(line))
    .map((line) => line.replace(/^npm (error|ERR!)\s*/, '').trim())
    .filter((line) => line && !/complete log|^(code|syscall|errno|path|dest)\s/.test(line))
    // npm heads its message with a word of its own (`notarget No matching version …`): the message is what tells.
    .map((line) => line.replace(/^[a-z][a-z0-9]*\s+(?=[A-Z])/, ''));
  return said[0] || stderr.trim().split('\n').at(-1) || wordsOf(error);
}
