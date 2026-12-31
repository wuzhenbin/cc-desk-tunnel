// Both spellings select the existing session permission mode, for terminals and SDK tasks alike.
export function permissionMode(values) {
  const mode = values['permission-mode'];
  if (!values.yolo && !values['dangerously-skip-permissions']) return mode;
  if (mode && mode !== 'bypassPermissions')
    throw new Error(
      '--yolo / --dangerously-skip-permissions conflicts with --permission-mode ' + mode,
    );
  return 'bypassPermissions';
}

// The agent --agent names for a new session: claude (the default) or codex, where the server offers it.
export function agentOption(values) {
  const agent = values.agent;
  if (agent === undefined || agent === 'claude') return undefined;
  if (agent !== 'codex') throw new Error(`--agent takes claude or codex, not ${agent}`);
  return agent;
}

export async function configureSession(service, session, values) {
  const mode = permissionMode(values);
  if (!mode && !values.model && !values.effort) return;
  if (mode === session.permissionMode && !values.model && !values.effort) return;
  await service.request({
    type: 'session.configure',
    sessionId: session.id,
    permissionMode: mode ?? session.permissionMode ?? 'auto',
    ...(values.model ? { model: values.model } : {}),
    ...(values.effort ? { effort: values.effort } : {}),
  });
}
