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
