import { combine, createEffect, createEvent, createStore, sample } from 'effector';
import { defaultTranslationSettings, type SaveTranslationSettings, type TranslateMessageRequest, type TranslateMessageResponse, type TranslationKeyProvider,
  type TranslationDirection, type TranslationProfile, type TranslationSettings, type TranslationSettingsResponse } from '@kuroko/contracts/translation';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, sessionStarted, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { browserStorageChanged } from '../../shared/browser/preferences';
import { readBrowserStorage, writeBrowserStorageFx } from '../../shared/browser/storage';
import { errorCode, type ErrorCode } from '../../shared/http/api';
import type { ChatInputMode } from '../../features/chat/extensions';
import { chatInputConfigurationOutdated } from '../../features/chat/model';
import { translationInputTransform } from '@kuroko/contracts/translation';

const endpoint = '/plugins/translation';
export const translationInitialized = createEvent();
const $translationInitialized = createStore(false).on(translationInitialized, () => true);
export const translationSettingsOpened = createEvent();
export const translationSettingsRetried = createEvent();
export const translationProfileChanged = createEvent<{ direction: TranslationDirection; changes: Partial<TranslationProfile> }>();
export const translationDisplayChanged = createEvent<Partial<Omit<TranslationSettings, TranslationDirection>>>();
export const translationKeyChanged = createEvent<{ provider: TranslationKeyProvider; value: string | null } | null>();
export const translationSettingsSaved = createEvent();
export const translationSettingsReset = createEvent();
const loadFx = createEffect((session: ActiveSession) => sessionRequest<TranslationSettingsResponse>(session, `${endpoint}/settings`));
const saveFx = createEffect(({ session, body }: { session: ActiveSession; body: SaveTranslationSettings }) =>
  sessionRequest<TranslationSettingsResponse>(session, `${endpoint}/settings`, { method: 'PUT', body }));
const loaded = inActiveSession(loadFx.done, (session) => session);
const saved = inActiveSession(saveFx.done, ({ session }) => session);
const loadFailed = inActiveSession(loadFx.fail, (session) => session);
const saveFailed = inActiveSession(saveFx.fail, ({ session }) => session);
export const $translation = createStore<TranslationSettingsResponse | null>(null)
  .on([loaded, saved], (_, { result }) => result).reset(sessionEnded);
export const $translationRevision = $translation.map((current) => current?.revision, { skipVoid: false });
export const $profileDraft = createStore<TranslationSettings>(defaultTranslationSettings())
  .on([loaded, saved], (_, { result }) => result.settings)
  .on(translationProfileChanged, (settings, { direction, changes }) => ({ ...settings, [direction]: { ...settings[direction], ...changes } }))
  .on(translationDisplayChanged, (settings, changes) => ({ ...settings, ...changes }))
  .reset(sessionEnded);
export const $keyDraft = createStore<SaveTranslationSettings['key'] | null>(null)
  .on(translationKeyChanged, (_, key) => key).reset(loaded, saved, translationSettingsReset, sessionEnded);
export const $translationDirty = combine($translation, $profileDraft, $keyDraft, (current, draft, key) =>
  Boolean(current && (JSON.stringify(current.settings) !== JSON.stringify(draft) || key !== null)));
export const $translationSettingsBusy = combine(loadFx.pending, saveFx.pending, (loading, saving) => loading || saving);
export const $translationSettingsError = createStore<ErrorCode | null>(null)
  .on([loadFailed, saveFailed], (_, { error }) => errorCode(error)).reset(loadFx, saveFx, translationSettingsReset, sessionEnded);
const resetDraft = sample({ clock: translationSettingsReset, source: $translation, filter: (current) => current !== null, fn: (current) => current!.settings });
$profileDraft.on(resetDraft, (_, settings) => settings);
export const $translationInputMode = combine($translation, $translationSettingsError, (current, error): ChatInputMode =>
  current ? current.settings.outgoing.automatic ? 'automatic' : current.settings.showDraftButton === false ? 'manual-hidden' : 'manual'
    : error ? 'unavailable' : 'loading');

sample({ clock: sessionStarted, filter: $translationInitialized, target: loadFx });
sample({ clock: translationSettingsOpened,
  source: { session: $activeSession, busy: $translationSettingsBusy, dirty: $translationDirty },
  filter: ({ session, busy, dirty }) => Boolean(session && !busy && !dirty), fn: ({ session }) => session!, target: loadFx });
sample({ clock: translationSettingsRetried,
  source: { session: $activeSession, busy: $translationSettingsBusy },
  filter: ({ session, busy }) => Boolean(session && !busy), fn: ({ session }) => session!, target: loadFx });
sample({ clock: chatInputConfigurationOutdated,
  source: { session: $activeSession, busy: $translationSettingsBusy, dirty: $translationDirty },
  filter: ({ session, busy, dirty }, id) => id === translationInputTransform && Boolean(session && !busy && !dirty),
  fn: ({ session }) => session!, target: loadFx });
sample({ clock: translationSettingsSaved,
  source: { session: $activeSession, current: $translation, settings: $profileDraft, key: $keyDraft, busy: $translationSettingsBusy },
  filter: ({ session, current, busy }) => Boolean(session && current && !busy),
  fn: ({ session, current, settings, key }) => ({ session: session!, body: { revision: current!.revision, settings, key: key ?? undefined } }),
  target: saveFx });
sample({ clock: loadFailed, fn: ({ params: session, error }) => ({ session, error }), target: protectedRequestFailed });
sample({ clock: saveFailed, fn: ({ params: { session }, error }) => ({ session, error }), target: protectedRequestFailed });

type VisualVisibility = Readonly<Record<string, boolean | undefined>>;
const emptyVisibility: VisualVisibility = {};
const visibilityStorageKey = (session: ActiveSession) => `kuroko:translation-visibility:${session.user.id}`;
function readVisibility(value: string | null): VisualVisibility {
  if (value === null) return emptyVisibility;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed).filter(([, visible]) => typeof visible === 'boolean')) : emptyVisibility;
  } catch {
    return emptyVisibility;
  }
}

export const visualTranslationVisibilityChanged = createEvent<{ messageKey: string; visible: boolean }>();
const loadVisibilityFx = createEffect((session: ActiveSession) => readVisibility(readBrowserStorage(visibilityStorageKey(session))));
const visibilityLoaded = inActiveSession(loadVisibilityFx.done, (session) => session);
export const $visualTranslationVisibility = createStore<VisualVisibility>(emptyVisibility)
  .on(visibilityLoaded, (_, { result }) => result)
  .on(visualTranslationVisibilityChanged, (visibility, { messageKey, visible }) => ({ ...visibility, [messageKey]: visible }))
  .reset(sessionStarted, sessionEnded);
sample({ clock: sessionStarted, filter: $translationInitialized, target: loadVisibilityFx });
sample({
  clock: browserStorageChanged,
  source: $activeSession,
  filter: (session, { key }) => session !== null && (key === null || key === visibilityStorageKey(session)),
  fn: (session) => session!,
  target: loadVisibilityFx,
});
const updateStoredVisibilityFx = createEffect(({ key, messageKey, visible }: { key: string; messageKey: string; visible: boolean }) => {
  const stored = readVisibility(readBrowserStorage(key));
  return { key, value: JSON.stringify({ ...stored, [messageKey]: visible }) };
});
sample({
  clock: visualTranslationVisibilityChanged,
  source: $activeSession,
  filter: (session) => session !== null,
  fn: (session, { messageKey, visible }) => ({ key: visibilityStorageKey(session!), messageKey, visible }),
  target: updateStoredVisibilityFx,
});
sample({ clock: updateStoredVisibilityFx.doneData, target: writeBrowserStorageFx });

type VisualInput = TranslateMessageRequest & { key: string; retry?: boolean };
type VisualResult = { status: 'pending' } | { status: 'ready'; blocks: string[] } | { status: 'failed'; code: ErrorCode };
export const visualTranslationRequested = createEvent<VisualInput>();
const translateFx = createEffect(({ session, chatId, blocks, revision }: VisualInput & { session: ActiveSession }) =>
  sessionRequest<TranslateMessageResponse>(session, `${endpoint}/message`, { method: 'POST', body: { chatId, blocks, revision }, timeoutMs: 45_000 }));
export const $visualTranslations = createStore<ReadonlyMap<string, VisualResult>>(new Map());
function replaceVisual(cache: ReadonlyMap<string, VisualResult>, key: string, result: VisualResult) {
  const next = new Map(cache);
  next.set(key, result);
  if (next.size > 250) {
    const oldest = [...next].find(([id, entry]) => id !== key && entry.status !== 'pending');
    if (oldest) next.delete(oldest[0]);
  }
  return next;
}
const translated = inActiveSession(translateFx.done, ({ session }) => session);
const failedTranslation = inActiveSession(translateFx.fail, ({ session }) => session);
$visualTranslations
  .on(translateFx, (cache, { key }) => replaceVisual(cache, key, { status: 'pending' }))
  .on(translated, (cache, { params: { key }, result }) => cache.has(key) ? replaceVisual(cache, key, { status: 'ready', blocks: result.blocks }) : cache)
  .on(failedTranslation, (cache, { params: { key }, error }) => cache.has(key) ? replaceVisual(cache, key, { status: 'failed', code: errorCode(error) }) : cache)
  .reset(saved, loaded, sessionEnded);
sample({ clock: visualTranslationRequested, source: { session: $activeSession, current: $translation, cache: $visualTranslations },
  filter: ({ session, current, cache }, { revision, key, retry }) => Boolean(session && current?.revision === revision &&
    (!cache.has(key) || (retry && cache.get(key)?.status === 'failed'))),
  fn: ({ session }, input) => ({ ...input, session: session! }), target: translateFx });
sample({ clock: failedTranslation, fn: ({ params: { session }, error }) => ({ session, error }), target: protectedRequestFailed });
sample({ clock: failedTranslation, source: { busy: $translationSettingsBusy, dirty: $translationDirty },
  filter: ({ busy, dirty }, { error }) => !busy && !dirty && errorCode(error) === 'translation_settings_conflict',
  fn: (_, { params: { session } }) => session, target: loadFx });
