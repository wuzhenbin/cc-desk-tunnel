import type { PermissionMode } from '@cc-desk-tunnel/protocol';
import type { T } from './i18n.ts';

// The names of Claude Code's modes as the mode menu shows them, and what each asks the user for.
export const modeName = (t: T, mode: PermissionMode) => t(`session:mode.${mode}.name`);
export const modeDetail = (t: T, mode: PermissionMode) => t(`session:mode.${mode}.detail`);
// The modes the shortcut goes through in turn. Asking about nothing is chosen only from the menu, after a warning.
const cycled: PermissionMode[] = ['auto', 'default', 'acceptEdits', 'plan'];
// A Codex session goes through the modes Codex has (`codexModes`).
export const nextMode = (mode: PermissionMode, only?: readonly PermissionMode[]) => {
  const modes = only ? cycled.filter((item) => only.includes(item)) : cycled;
  return modes[(modes.indexOf(mode) + 1) % modes.length]!;
};
