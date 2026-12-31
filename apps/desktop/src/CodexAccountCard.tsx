import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { CodexAccount } from '@cc-desk-tunnel/protocol';
import { wordsText } from '@cc-desk-tunnel/i18n';
import { localeOf, useT } from './i18n.ts';
import type { ProxyClient } from './client.ts';
import { IconButton, Row } from './ui.tsx';

type Window = NonNullable<NonNullable<CodexAccount['limits']>['primary']>;

// The account the service's Codex is signed in to, and how its limits stand, read anew each time the page opens or
// the user asks. Signing in stays with the official `codex login` on the service; this only tells.
export default function CodexAccountCard({ client }: { client: ProxyClient }) {
  const t = useT();
  const [account, setAccount] = useState<CodexAccount | null>(null);
  const [reading, setReading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const read = useCallback(() => {
    setReading(true);
    setFailure(null);
    client
      .fetch({ type: 'codex.account.read' })
      .then(({ type: _type, requestId: _id, ...read }) => setAccount(read))
      .catch((error: Error) => setFailure(error.message))
      .finally(() => setReading(false));
  }, [client]);
  useEffect(read, [read]);
  const period = (window: Window) =>
    window.windowMinutes == null
      ? t('account:codex.window')
      : window.windowMinutes % 1440 === 0
        ? t('account:codex.days', { count: window.windowMinutes / 1440 })
        : window.windowMinutes % 60 === 0
          ? t('account:codex.hours', { count: window.windowMinutes / 60 })
          : t('account:codex.minutes', { count: window.windowMinutes });
  const windows = [account?.limits?.primary, account?.limits?.secondary].filter(
    (window): window is Window => !!window,
  );
  return (
    <>
      <div className="page-heading account-section-title">
        <h2>{t('account:codex.title')}</h2>
        <IconButton title={t('account:codex.refresh')} disabled={reading} onClick={read}>
          <RefreshCw />
        </IconButton>
      </div>
      <div className="card account-card" aria-busy={reading}>
        {failure && (
          <p className="error-text" role="alert">
            {failure}
          </p>
        )}
        {!account ? (
          !failure && <p className="muted">{t('account:codex.reading')}</p>
        ) : (
          <>
            {account.detail && (
              <p className="error-text" role="alert">
                {wordsText(t, account.detail)}
              </p>
            )}
            <Row
              title={t('account:codex.state')}
              detail={account.signedIn ? undefined : t('account:codex.signInHint')}
            >
              <span className="setting-value">
                {account.signedIn
                  ? (account.email ?? t('account:codex.signedIn'))
                  : t('account:codex.signedOut')}
              </span>
            </Row>
            {account.plan && (
              <Row title={t('account:codex.plan')}>
                <span className="setting-value">{account.plan}</span>
              </Row>
            )}
            {account.version && (
              <Row title={t('account:codex.version')}>
                <span className="setting-value">{account.version}</span>
              </Row>
            )}
            {windows.length > 0 && (
              <div className="quota-list">
                {windows.map((window, index) => (
                  <div className="quota-row" key={index}>
                    <div>
                      <strong>{period(window)}</strong>
                      <span>
                        {t('account:quota.utilization', {
                          used: Math.round(window.usedPercent),
                          left: Math.max(0, 100 - Math.round(window.usedPercent)),
                        })}
                      </span>
                    </div>
                    <progress max={100} value={Math.min(100, Math.max(0, window.usedPercent))} />
                    <small>
                      {window.resetsAt
                        ? t('account:quota.resets', {
                            time: new Date(window.resetsAt * 1000).toLocaleString(localeOf(t)),
                          })
                        : t('account:quota.noReset')}
                    </small>
                  </div>
                ))}
              </div>
            )}
            {account.limits?.reached && <p className="error-text">{t('account:codex.reached')}</p>}
          </>
        )}
      </div>
    </>
  );
}
