import {
  createI18n,
  languages,
  sourceLanguage,
  type Language,
  type MessageKey,
} from '@cc-desk-tunnel/i18n';

// codexdt's words, in the language the client said it shows (its start request), else the catalogs' own. They
// reach the user as text: an error frame the client prints, or a refusal the Codex TUI shows as it is.
const instances = new Map<Language, ReturnType<typeof createI18n>>();
export function codexWords(language?: string) {
  const chosen = languages.find((item) => item === language) ?? sourceLanguage;
  let i18n = instances.get(chosen);
  if (!i18n) instances.set(chosen, (i18n = createI18n(chosen)));
  const { t } = i18n;
  const say: Say = (key, params) => String(t(key as never, params as never));
  return say;
}
export type Say = (
  key: MessageKey & `service:${string}`,
  params?: Record<string, string>,
) => string;
