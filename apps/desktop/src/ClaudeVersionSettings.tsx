import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ClaudeUse, ClaudeUses } from '@cc-desk-tunnel/protocol';
import { say, useT } from './i18n.ts';
import type { ProxyClient } from './client.ts';
import { Row, SettingsHeading } from './ui.tsx';

const versionPattern = /^\d+\.\d+\.\d+$/;

// The Claude Code versions of the service: the bundled one, and a custom one the user installs beside it and chooses
// for conversations or terminals. Installing goes on in the service; every window follows it. The Codex CLI's are
// kept the same way (`cli`), the bundled one being the one PROXY_CODEX_PATH names.
export default function ClaudeVersionSettings({
  client,
  cli = 'claude',
}: {
  client: ProxyClient;
  cli?: 'claude' | 'codex';
}) {
  const t = useT();
  const versions = useSyncExternalStore(client.subscribe, () =>
    cli === 'codex' ? client.getSnapshot().codexVersions : client.getSnapshot().claudeVersions,
  );
  const k = cli === 'codex' ? 'codexVersions' : 'claudeVersions';
  const command = {
    get: cli === 'codex' ? 'codex.versions.get' : 'claude.versions.get',
    install: cli === 'codex' ? 'codex.versions.install' : 'claude.versions.install',
    remove: cli === 'codex' ? 'codex.versions.remove' : 'claude.versions.remove',
    use: cli === 'codex' ? 'codex.versions.use' : 'claude.versions.use',
  } as const;
  const [failure, setFailure] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [typed, setTyped] = useState('');
  useEffect(() => {
    client
      .fetch({ type: command.get, check: true })
      .catch((error: Error) => setFailure(error.message));
  }, [client, command.get]);
  async function send(command: Parameters<ProxyClient['fetch']>[0]) {
    setFailure(null);
    setSending(true);
    try {
      await client.fetch(command);
      return true;
    } catch (error) {
      setFailure(error instanceof Error ? error.message : t('settings:saveFailed'));
      return false;
    } finally {
      setSending(false);
    }
  }
  if (!versions)
    return failure ? (
      <p className="error-text" role="alert">
        {failure}
      </p>
    ) : null;
  const { bundled, custom, latest, uses, state } = versions;
  const working = state === 'installing' || state === 'checking';
  const busy = sending || working;
  const wanted = typed.trim();
  const option = (use: keyof ClaudeUses, title: string, detail: string) => (
    <Row title={title} detail={detail}>
      <select
        aria-label={title}
        disabled={busy || !custom}
        value={uses[use]}
        onChange={({ target }) => {
          const value = target.value as ClaudeUse;
          void send({
            type: command.use,
            uses: use === 'chat' ? { chat: value } : { terminal: value },
          });
        }}
      >
        <option value="bundled">
          {t(`settings:${k}.bundledOption`, { version: bundled ?? '—' })}
        </option>
        {custom && (
          <option value="custom">{t(`settings:${k}.customOption`, { version: custom })}</option>
        )}
      </select>
    </Row>
  );
  return (
    <>
      <SettingsHeading help="settings#version">{t(`settings:${k}.heading`)}</SettingsHeading>
      <p className="muted page-section-note">
        {t(versions.available ? `settings:${k}.intro` : `settings:${k}.unavailable`)}
      </p>
      {(failure || state === 'failed') && (
        <p className="error-text" role="alert">
          {failure ?? (versions.detail ? say(versions.detail) : '')}
        </p>
      )}
      {state === 'installing' && (
        <p className="muted page-section-note" role="status">
          {versions.target
            ? t(`settings:${k}.installing`, { version: versions.target })
            : t(`settings:${k}.checking`)}
        </p>
      )}
      <div className="settings-list card">
        <Row title={t(`settings:${k}.bundled`)} detail={t(`settings:${k}.bundledDetail`)}>
          <span className="setting-value">{bundled ?? '—'}</span>
        </Row>
        {versions.available && (
          <>
            <Row title={t(`settings:${k}.custom`)} detail={t(`settings:${k}.customDetail`)}>
              <span className="setting-actions">
                {/* Whether one is installed reads at a glance, as a state beside the row. */}
                <span
                  className={`claude-version-state${state === 'installing' ? ' installing' : custom ? ' installed' : ''}`}
                >
                  {state === 'installing'
                    ? t(`settings:${k}.installingState`)
                    : custom
                      ? t(`settings:${k}.installed`, { version: custom })
                      : t(`settings:${k}.none`)}
                </span>
                {custom && (
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    onClick={() => void send({ type: command.remove })}
                  >
                    {t(`settings:${k}.remove`)}
                  </button>
                )}
              </span>
            </Row>
            <Row
              title={t(`settings:${k}.latest`)}
              detail={
                state === 'checking'
                  ? t(`settings:${k}.checking`)
                  : latest
                    ? t(`settings:${k}.latestDetail`, { version: latest })
                    : t(`settings:${k}.latestUnknown`)
              }
            >
              <button
                type="button"
                className="button primary"
                disabled={busy || (!!latest && latest === custom)}
                onClick={() => void send({ type: command.install, version: 'latest' })}
              >
                {latest && latest === custom
                  ? t(`settings:${k}.upToDate`)
                  : latest
                    ? t(`settings:${k}.installVersion`, { version: latest })
                    : t(`settings:${k}.installLatest`)}
              </button>
            </Row>
            <Row title={t(`settings:${k}.specific`)} detail={t(`settings:${k}.specificDetail`)}>
              <form
                className="setting-actions"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (versionPattern.test(wanted))
                    void send({ type: command.install, version: wanted }).then(
                      (done) => done && setTyped(''),
                    );
                }}
              >
                <input
                  aria-label={t(`settings:${k}.specific`)}
                  value={typed}
                  placeholder={t(`settings:${k}.specificPlaceholder`, {
                    version: latest ?? (cli === 'codex' ? '0.179.0' : '2.1.0'),
                  })}
                  maxLength={20}
                  spellCheck={false}
                  disabled={busy}
                  onChange={(event) => setTyped(event.target.value)}
                />
                <button className="button" disabled={busy || !versionPattern.test(wanted)}>
                  {t(`settings:${k}.install`)}
                </button>
              </form>
            </Row>
            {option('chat', t(`settings:${k}.chat`), t(`settings:${k}.chatDetail`))}
            {option('terminal', t(`settings:${k}.terminal`), t(`settings:${k}.terminalDetail`))}
          </>
        )}
      </div>
    </>
  );
}
