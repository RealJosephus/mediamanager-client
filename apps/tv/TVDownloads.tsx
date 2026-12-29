import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppState, Platform, ScrollView, Text, View } from 'react-native';
import { formatMeasurement, formatNumber } from '@mediamanager/i18n';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { accountChoices } from '@mediamanager/app-state/accounts';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { useForegroundPlayback } from '@mediamanager/app-state/music-playback';
import { downloadRepairs, downloadSequence, followsDownload, type DownloadRequest, type DownloadSelection } from '@mediamanager/app-state/offline-editions';
import { downloadFailure, downloadStatus, sameFile, transferring, type DownloadEntry, type DownloadItem } from '@mediamanager/app-state/offline-model';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { Action, ConfirmationDialog, PanelHeading } from './Action';
import { VideoPlayer, type PlaybackState } from './VideoPlayer';
import type { DeviceDownloads as Downloads } from '@mediamanager/app-state/device-downloads';

type Insets = { paddingHorizontal: number; paddingVertical: number };
type Opened = Awaited<ReturnType<Downloads['open']>>;
export type DownloadPage = { selection?: DownloadSelection; transfer?: Promise<void> };

function actionError(reason: unknown) {
  const code = reason instanceof Error ? reason.message : undefined;
  if (code === 'download-changed') return 'library:downloadChanged';
  if (code === 'parts') return 'library:partsUnavailable';
  if (code === 'forbidden' || code === 'response' || code === 'request') return downloadFailure[code];
  return 'library:downloadError';
}

function useEntries(store: Downloads, slot: string) {
  const [snapshot, set] = useState<{ slot: string; entries?: DownloadEntry[] }>();
  const [revision, retry] = useState(0);
  useEffect(() => {
    let active = true, dirty = false, reading = false, scheduled: ReturnType<typeof setTimeout> | undefined;
    // The OS may reclaim cached files while the app is suspended. Check
    // on entry and foreground and skip the full check on progress events.
    let checkFiles = true;
    const refresh = async () => {
      if (reading) { dirty = true; return; }
      reading = true;
      try {
        const verify = checkFiles;
        checkFiles = false;
        const entries = await store.list(slot, verify);
        if (active) set({ slot, entries });
      } catch { if (active) set({ slot }); }
      finally {
        reading = false;
        if (active && dirty) { dirty = false; schedule(); }
      }
    };
    const schedule = () => {
      if (scheduled === undefined) scheduled = setTimeout(() => { scheduled = undefined; void refresh(); }, 180);
    };
    const unsubscribe = store.subscribe(changed => { if (changed === slot) schedule(); });
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') { checkFiles = true; schedule(); }
    });
    void refresh();
    return () => { active = false; clearTimeout(scheduled); unsubscribe(); subscription.remove(); };
  }, [store, slot, revision]);
  return { entries: snapshot?.slot === slot ? snapshot.entries : undefined,
    failed: snapshot?.slot === slot && !snapshot.entries, retry: () => retry(value => value + 1) };
}

export function TVDownloadAction({ store, selection, open, busy }: {
  store: Downloads; selection: DownloadSelection; open(page: DownloadPage): void; busy: boolean;
}) {
  const t = useMessages();
  const { entries, failed } = useEntries(store, selection.slotId);
  const found = entries?.find(entry => sameFile(entry.item, selection));
  const sequence = found && entries && downloadSequence(found, entries);
  const start = !!entries && (!found || sequence?.incomplete);
  return <Action icon="download" disabled={busy || (!entries && !failed)}
    label={start ? t('library:saveOffline') : t('library:downloads')}
    description={sequence?.incomplete ? t('library:downloadIncomplete') : sequence ? t(downloadStatus[sequence.entry.state]) : undefined} press={() => {
      const transfer = start ? store.start(selection) : undefined;
      // The detail may close before the first catalog lookup settles.
      void transfer?.catch(() => {});
      open({ selection, transfer });
    }} />;
}

function OfflineVideo({ store, opened, finish, insets }: {
  store: Downloads; opened: Opened; finish(ended: boolean, lost: boolean): void; insets: Insets;
}) {
  useForegroundPlayback(true);
  const last = useRef<PlaybackState | undefined>(undefined);
  const mounted = useRef(false);
  const closing = useRef(false), reported = useRef(0), lost = useRef(false);
  const { item } = opened;
  const forwardedAt = useRef(Date.now());
  const flush = useCallback(async (ended: boolean, final = false) => {
    const state = last.current;
    if (!state || !opened.current()) return;
    const duration = state.duration > 0 ? state.duration : item.duration;
    const now = Date.now(), forward = final || state.paused || now - forwardedAt.current >= 30_000;
    if (forward) forwardedAt.current = now;
    try { await store.position(item, state.time, duration, ended, forward); lost.current = false; }
    catch { lost.current = true; }
  }, [store, item, opened]);
  function close(ended = false) {
    if (closing.current) return;
    closing.current = true;
    void flush(ended, true).then(() => { if (mounted.current) finish(ended && opened.current(), lost.current); });
  }
  useBackAction('stage', () => close());
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; if (!closing.current) void flush(false, true); };
  }, [flush]);
  return <VideoPlayer item={{ uri: opened.file, name: item.title }} insets={insets} close={() => close()}
    offline={{ item, observe(state) {
      if (closing.current) return;
      if (!opened.current()) return close();
      const paused = last.current?.paused;
      last.current = state;
      if (state.ended) return close(true);
      if (paused !== state.paused || (!state.paused && Date.now() - reported.current >= 5000)) {
        reported.current = Date.now();
        void flush(false);
      }
    } }} />;
}

export function TVDownloads({ store, slots, page, close, insets }: {
  store: Downloads; slots: ConnectionSlot[]; page: DownloadPage; close(): void; insets: Insets;
}) {
  const t = useMessages(), { formatLocale } = useDeviceFormats();
  const [slot, choose] = useState(page.selection?.slotId ?? slots[0]!.slotId);
  const allowed = slots.some(value => value.slotId === slot);
  const { entries, failed, retry } = useEntries(store, slot);
  const [opened, play] = useState<Opened>();
  const [pending, confirm] = useState<DownloadEntry>();
  const [opening, wait] = useState(false);
  const [starting, startingNow] = useState(!!page.transfer);
  const [error, showError] = useState('');
  const [gap, missing] = useState<DownloadItem>();
  const turn = useRef(0);
  const playing = useRef(false);
  useLayoutEffect(() => {
    if (!allowed) close();
    return () => { turn.current++; };
  }, [allowed, slot, close]);
  useEffect(() => {
    if (!page.transfer) return;
    let current = true;
    void page.transfer.catch(reason => { if (current) showError(t(actionError(reason))); })
      .finally(() => { if (current) startingNow(false); });
    return () => { current = false; };
  }, [page, t]);
  function manage(action: Promise<void>) {
    const request = turn.current;
    showError('');
    void action.catch(reason => {
      if (turn.current === request) {
        showError(t(actionError(reason)));
        if (reason?.message === 'download-changed') retry();
      }
    });
  }
  async function open(item: DownloadItem, continuation = false, expected?: string) {
    if (playing.current || item.slotId !== slot || !allowed) return;
    playing.current = true;
    const request = ++turn.current;
    wait(true);
    if (!continuation) showError('');
    missing(undefined);
    try {
      const next = item.part?.next;
      const result = await store.open(continuation && next ? { ...next, slotId: slot } : item, expected);
      if (request !== turn.current || !result.current()) return;
      if (result.item.slotId !== slot || (continuation ? !followsDownload(item, result.item) : !sameFile(item, result.item))) throw Error('missing');
      play(result);
    } catch (reason) {
      if (request !== turn.current) return;
      if (continuation) missing(item);
      showError(t(continuation ? 'library:offlinePartMissing' : actionError(reason)));
    } finally { playing.current = false; if (request === turn.current) wait(false); }
  }
  if (!allowed) return null;
  if (opened) return <OfflineVideo key={opened.file} store={store} opened={opened} insets={insets}
    finish={(ended, lost) => {
      play(undefined);
      if (lost) showError(t('library:offlinePositionError'));
      if (ended && opened.item.part?.next) void open(opened.item, true);
    }} />;

  const accounts = accountChoices(slots, formatLocale);
  const label = (item: DownloadItem) => [item.title, item.edition !== item.title && item.edition,
    item.part && t('library:downloadPart', { part: item.part.number, total: item.part.count })].filter(Boolean).join(' · ');
  const selection = page.selection?.slotId === slot ? page.selection : undefined;
  const target = selection && entries?.find(entry => sameFile(entry.item, selection));
  const repairs: DownloadRequest[] = entries ? downloadRepairs(entries) : [];
  if (selection && entries && !target && !repairs.some(item => sameFile(item, selection))) repairs.push(selection);
  return <View style={insets} className="flex-1 bg-canvas gap-4">
    <PanelHeading title={t('library:downloads')} close={close} />
    {Platform.OS === 'ios' && <Text className="text-secondary text-lg">{t('home:deviceStorage')}</Text>}
    <ScrollView contentContainerStyle={{ gap: 20, padding: 10 }}>
      <View className="flex-row flex-wrap gap-3">
        {accounts.map(account => <Action key={account.value} label={account.label} selected={account.value === slot}
          disabled={opening} press={() => { choose(account.value); showError(''); missing(undefined); }} />)}
      </View>
      {!!error && <Text accessibilityLiveRegion="polite" className="text-ink text-xl">{error}</Text>}
      {gap && <Action label={t('common:retry')} press={() => void open(gap, true)} disabled={opening} />}
      {failed && <Action label={t('common:retry')} description={t('library:downloadError')} press={retry} />}
      {!failed && (!entries || opening || starting && !entries.length) && <Text className="text-secondary text-xl">{t('library:loading')}</Text>}
      {entries && !entries.length && !starting && <Text className="text-secondary text-xl">{t('library:noDownloads')}</Text>}
      {!starting && repairs.map(item => <Action key={JSON.stringify([item.slotId, item.itemId, item.versionId, item.mediaSourceId])}
        icon="download" label={t('library:saveOffline')} disabled={opening}
        description={'repair' in item ? [item.title, item.edition, t('library:downloadIncomplete')].join(' · ') : label(item)}
        press={() => { startingNow(true); manage(store.start(item).finally(() => startingNow(false))); }} />)}
      {entries?.map(entry => {
        const { item, state, bytes, total } = entry;
        const ready = state === 'ready', active = transferring(entry);
        const size = t('player:cacheSize', { size: formatNumber(bytes, formatLocale) });
        const percent = total && !ready ? ' · ' + formatMeasurement(Math.min(99, Math.floor(100 * bytes / total)) / 100, formatLocale, 0, 'percent') : '';
        return <View key={JSON.stringify([slot, item.itemId, item.versionId])} className="gap-3">
          <Text className="text-ink text-2xl font-semibold">{label(item)}</Text>
          <Text className="text-secondary text-lg">{t(downloadStatus[state])} · {size}{percent}</Text>
          {entry.error && <Text className="text-ink text-lg">{t(downloadFailure[entry.error])}</Text>}
          <View className="flex-row flex-wrap gap-3">
            <Action preferred={entry === target} disabled={opening}
              label={t(ready ? 'library:playOffline' : active ? 'common:pause' : entry.error ? 'common:retry' : 'library:resumeDownload')}
              press={() => ready ? void open(item, false, entry.revision)
                : manage(active ? store.pause(item, entry.revision) : store.resume(item, entry.revision))} />
            <Action label={t(ready ? 'library:removeDownload' : 'library:cancelDownload')} disabled={opening} press={() => confirm(entry)} />
          </View>
        </View>;
      })}
    </ScrollView>
    {pending && <ConfirmationDialog title={t(pending.state === 'ready' ? 'library:confirmRemoveDownload' : 'library:confirmCancelDownload')}
      label={t(pending.state === 'ready' ? 'library:removeDownload' : 'library:cancelDownload')} cancelLabel={t('library:keepDownload')}
      cancel={() => confirm(undefined)} confirm={() => { confirm(undefined); manage(store.remove(pending.item, pending.revision)); }}>
      <Text className="text-ink text-xl">{label(pending.item)}</Text>
    </ConfirmationDialog>}
  </View>;
}
