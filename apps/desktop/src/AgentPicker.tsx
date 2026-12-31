import type { Agent } from '@cc-desk-tunnel/protocol';
import { useT } from './i18n.ts';

// The agent of the session: Claude Code or Codex, where the service has Codex. It is chosen before the session's first
// message and kept from then on, which a session that started shows as a mark of its agent.
export default function AgentPicker({
  agent,
  agents,
  changeable,
  disabled,
  change,
}: {
  agent: Agent;
  agents: Agent[];
  changeable: boolean;
  disabled: boolean;
  change: (agent: Agent) => void;
}) {
  const t = useT();
  if (!changeable || agents.length < 2)
    return agent === 'codex' ? (
      <span className="chip agent-mark" title={t('session:agentKind.fixed')}>
        {t('session:agentKind.codex')}
      </span>
    ) : null;
  return (
    <div className="agent-picker" role="radiogroup" aria-label={t('session:agentKind.label')}>
      {agents.map((option) => (
        <button
          type="button"
          role="radio"
          key={option}
          aria-checked={option === agent}
          className={option === agent ? 'chip selected' : 'chip'}
          title={t('session:agentKind.hint')}
          disabled={disabled}
          onClick={() => option !== agent && change(option)}
        >
          {t(`session:agentKind.${option}`)}
        </button>
      ))}
    </div>
  );
}
