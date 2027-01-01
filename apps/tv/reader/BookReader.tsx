import { usePreference, type PreferenceStore } from '@mediamanager/app-state/preferences';
import { useReaderProgress } from '@mediamanager/app-state/reader-session';
import { colors } from '@mediamanager/design-tokens';
import { formatMeasurement } from '@mediamanager/i18n';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { pageSpread, pageTurn, readingThemes, spreadsEnabled, type Chapter,
  type ReadingDirection, type ReadingPhase } from '@mediamanager/app-state/reading';
import type { LibraryBook } from '@mediamanager/app-state/library';
import type { SourceBookProgressInput } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState } from 'react';
import { useTvOverlay } from '../useTvOverlay';
import { Modal } from '../LocalizedModal';
import { Text } from '../LocalizedText';
import { Animated, AppState, BackHandler, Platform, Pressable, TextInput,
  TVFocusGuideView, useTVEventHandler, useWindowDimensions, View, type PressableInstance } from 'react-native';
import { Action, NavigationAction, useFocusTarget } from '../Action';
import { TVChoices } from '../PluginFields';
import { BookSurface, type SurfaceHandle } from './BookSurface';
import { ReaderContents } from './ReaderContents';
import type { Location, ReaderDisplay, ReaderEvent } from './session';

export type Insets = { paddingHorizontal: number; paddingVertical: number };

export function BookReader({ book, insets, save, close, preferences, rememberDirection }: {
  preferences: PreferenceStore;
  book: LibraryBook; insets: Insets; save(progress: SourceBookProgressInput): Promise<void>; close(): void;
  rememberDirection(value?: ReadingDirection): Promise<void>;
}) {
  const t = useMessages(), progress = useReaderProgress(book, save);
  const surface = useRef<SurfaceHandle>(null), pageFocused = useRef(false), turning = useRef(false);
  const pageButton = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  const [location, setLocation] = useState<Location>(), [excerpt, setExcerpt] = useState('');
  const [failed, setFailed] = useState<'library:readerError' | 'reader:limit' | 'reader:pdfLimit'>();
  const [password, setPassword] = useState(''), [prompt, setPrompt] = useState<'first' | 'wrong'>();
  const [attempt, setAttempt] = useState(0), [busy, setBusy] = useState(true);
  const [phase, setPhase] = useState<ReadingPhase>({ stage: 'loading' });
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    // Offer recovery without interrupting a slow download or moving focus
    // away from a page that may still finish rendering.
    setStalled(false);
    if (!busy) return;
    const timer = setTimeout(() => setStalled(true), 8000);
    return () => clearTimeout(timer);
  }, [busy, attempt, phase.stage, phase.done]);
  const [chapters, setChapters] = useState<Chapter[]>([]), [drawer, setDrawer] = useState(false);
  const [publication, setPublication] = useState<ReadingDirection>(), [override, setOverride] = useState(book.directionOverride);
  const [directionError, setDirectionError] = useState(false);
  const theme = usePreference(preferences, 'reader_theme', 'light');
  const layout = usePreference(preferences, 'reader_spread', 'auto');
  const { width, height } = useWindowDimensions();
  const [available, setAvailable] = useState(0);
  const paired = spreadsEnabled(layout.value, width, height, available);
  const direction = override ?? book.readingDirection ?? publication ?? 'ltr';
  const { cjk, formatLocale } = useDeviceFormats();
  const display: ReaderDisplay = { paper: theme.value, direction: override ?? book.readingDirection, paired, cjk };
  const initialDisplay = useRef<ReaderDisplay>(display);
  if (!surface.current) initialDisplay.current = display;
  const [initial, setInitial] = useState(book);
  const [footerEntry, footerRef] = useFocusTarget();
  const [reading, setReading] = useState(false);
  const { opacity, wake } = useTvOverlay(reading && !busy && !failed && !prompt && !progress.failure && !drawer ? book.id : undefined);
  const focusPage = () => requestAnimationFrame(() => pageButton.current?.requestTVFocus?.());
  const closeContents = () => { setDrawer(false); focusPage(); };
  const stay = () => { if (!progress.exiting) { progress.stay(); focusPage(); } };
  const back = async (discard = false) => {
    if (await progress.exit(discard)) close();
  };
  const backRef = useRef<() => void>(() => {});
  backRef.current = () => {
    if (drawer) closeContents();
    else if (progress.confirm) stay();
    else void back();
  };
  useEffect(() => {
    const remote = BackHandler.addEventListener('hardwareBackPress', () => { backRef.current(); return true; });
    const activity = AppState.addEventListener('change', state => { if (state !== 'active') void progress.flush(); });
    return () => { remote.remove(); activity.remove(); };
  }, [progress.flush]);

  function event(value: ReaderEvent) {
    if (progress.leaving.current) return;
    if (value.kind === 'phase') { setPhase(value.value); return; }
    if (value.kind === 'contents') {
      setPublication(value.direction);
      setChapters(previous => value.append ? [...previous, ...value.entries] : value.entries);
      return;
    }
    const moved = turning.current;
    turning.current = false;
    setBusy(false);
    if (value.kind === 'error') {
      setFailed(value.limit ? book.format === 'pdf' ? 'reader:pdfLimit' : 'reader:limit' : 'library:readerError');
      return;
    }
    if (value.kind === 'password') { setPassword(''); setPrompt(value.wrong ? 'wrong' : 'first'); return; }
    setExcerpt(value.excerpt ?? '');
    setLocation(value.location);
    progress.accept(value.location, moved);
  }
  const spread = location && 'page' in location && pageSpread(location.page, location.count, paired);
  const previous = location && ('page' in location ? spread && spread.previous !== undefined : location.previous);
  const next = location && ('page' in location ? spread && spread.next !== undefined : location.next);
  const locked = busy || !!failed || progress.exiting || !!prompt || progress.confirm;
  const appliedCjk = useRef(cjk);
  useEffect(() => {
    if (book.format === 'epub' && !locked && surface.current && appliedCjk.current !== cjk) {
      appliedCjk.current = cjk;
      repaint({ cjk });
    }
  }, [cjk, locked, book.format]);
  function turn(step: -1 | 1) {
    if (locked || drawer || turning.current || !(step > 0 ? next : previous) || !surface.current) return;
    turning.current = true;
    setBusy(true); setPhase({ stage: 'rendering' });
    surface.current.turn(step);
  }
  useTVEventHandler(input => {
    wake();
    if (!pageFocused.current || (input.eventKeyAction != null && Number(input.eventKeyAction) === 0)) return;
    if (input.eventType === 'right' || input.eventType === 'swipeRight') turn(pageTurn(direction, 'ArrowRight') ? 1 : -1);
    if (input.eventType === 'left' || input.eventType === 'swipeLeft') turn(pageTurn(direction, 'ArrowLeft') ? 1 : -1);
  });
  function unlock(value = password) {
    if (!value || !prompt) return;
    setPrompt(undefined); setBusy(true);
    surface.current?.unlock(value); setPassword('');
  }
  function retry() {
    turning.current = false;
    setPhase({ stage: 'loading' });
    initialDisplay.current = display;
    if (location) setInitial({ ...book, position: 'page' in location ? location.page : location.fraction });
    setFailed(undefined); setBusy(true); setAttempt(value => value + 1);
  }
  function repaint(changes: Partial<ReaderDisplay>) {
    if (locked || !surface.current) return;
    setBusy(true); setPhase({ stage: 'rendering' });
    surface.current.configure({ ...display, ...changes });
  }
  const number = (value: number) => formatMeasurement(value, formatLocale);
  const status = location && ('page' in location ? spread && spread.pages.length > 1 ?
    t('reader:spread', { start: number(spread.pages[0]! + 1), end: number(spread.pages[1]! + 1), total: number(location.count) }) :
    t('reader:of', { page: number(location.page + 1), total: number(location.count) }) :
    t('library:readerPercent', { percent: number(Math.round(location.fraction * 100)) }));
  const percent = phase.total && phase.done !== undefined && phase.done <= phase.total
    ? ' · ' + t('reader:progress', { percent: number(Math.round(100 * phase.done / phase.total)) }) : '';
  const themeable = book.format === 'epub' || book.format === 'pdf';
  const paper = theme.value, light = themeable && paper !== 'dark';
  const margin = { paddingHorizontal: Math.max(insets.paddingHorizontal, width >= 1024 ? 64 : width >= 640 ? 40 : 20),
    paddingVertical: Math.max(insets.paddingVertical, width >= 1024 ? 48 : width >= 640 ? 32 : 20) };
  const passwordForm = prompt && <View className="gap-2">
    <Text className="text-ink text-lg">{t(prompt === 'wrong' ? 'library:readerWrongPassword' : 'library:readerPassword')}</Text>
    <View className="flex-row items-center gap-2">
      <Action label={t('library:readerUnlock')} press={() => unlock()} disabled={!password} />
      <TextInput accessibilityLabel={t('library:readerPassword')} secureTextEntry autoFocus autoCapitalize="none" autoCorrect={false} value={password}
        returnKeyType="go" submitBehavior="blurAndSubmit" onChangeText={setPassword} onSubmitEditing={e => unlock(e.nativeEvent.text)}
        className="flex-1 bg-stage text-ink rounded-lg p-2 text-lg border-2 border-transparent focus:border-white" />
      <Action label={t('common:cancel')} press={() => void back()} />
    </View>
  </View>;
  return <View style={margin} className="flex-1 gap-2 bg-canvas">
    <Animated.View style={{ flexDirection: 'row', alignItems: 'center', height: 52, paddingHorizontal: 12, gap: 12,
      backgroundColor: light ? paper === 'sepia' ? colors.sepia.canvas : '#ffffff' : colors.dark.canvas, opacity }}>
      <Text accessibilityRole="header" numberOfLines={1} className={light ? 'flex-1 text-black text-2xl font-semibold' : 'flex-1 text-ink text-2xl font-semibold'}>{book.title}</Text>
      <Text accessibilityLiveRegion="polite" style={{ fontVariant: ['tabular-nums'] }} className={light ? 'text-black text-lg' : 'text-secondary text-lg'}>
        {busy ? t(`reader:${phase.stage}`) + percent : status}</Text>
      {busy && stalled
        ? <Action key="reopen" light={light} label={t('reader:retryOpen')} disabled={progress.exiting}
            press={() => { retry(); focusPage(); }} />
        : location && !prompt && <Action key="finish" label={t(progress.finished ? 'library:readerFinished' : 'library:readerMarkFinished')}
            light={light} press={progress.finish} disabled={progress.finished || locked} />}
    </Animated.View>
    {/* Android TV can cover the entire footer with a floating keyboard.
        Keep the pending PDF session mounted while entering or retrying a password. */}
    {Platform.OS === 'android' && passwordForm}
    <TVFocusGuideView trapFocusLeft trapFocusRight style={{ flex: 1 }}>
      <Pressable ref={pageButton} focusable={!prompt && !failed} accessible accessibilityRole="button"
        accessibilityState={{ busy }}
        accessibilityLabel={busy ? t(`reader:${phase.stage}`) : excerpt ? t('reader:excerpt', { excerpt }) : t('reader:reading')}
        hasTVPreferredFocus={!prompt && !failed} onFocus={() => { pageFocused.current = true; setReading(true); }}
        onBlur={() => { pageFocused.current = false; setReading(false); }} nextFocusDown={footerEntry}
        onLayout={e => setAvailable(e.nativeEvent.layout.width)}
        onPress={wake} className="flex-1 overflow-hidden border-2 border-transparent focus:border-white bg-stage">
        <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flex: 1 }}>
          {!!available && theme.loaded && layout.loaded && <BookSurface key={attempt} ref={surface}
            book={initial} initialDisplay={initialDisplay.current} event={event} />}
        </View>
      </Pressable>
    </TVFocusGuideView>
    {Platform.OS !== 'android' && passwordForm}
    {failed && <View className="flex-row gap-3 items-center">
      <Text accessibilityRole="alert" className="text-ink text-lg">{t(failed)}</Text>
      <Action label={t('reader:retryOpen')} preferred press={retry} />
    </View>}
    {(theme.failed || layout.failed || directionError) && <Text accessibilityRole="alert" className="text-ink">{t('common:preferenceError')}</Text>}
    {progress.failure && !progress.confirm && <View className="flex-row gap-3 items-center">
      <Text accessibilityRole="alert" className="flex-1 text-ink text-lg">{t(progress.feedback.message)}</Text>
      <Action label={t(progress.feedback.retry)} disabled={progress.saving || progress.exiting} press={() => void progress.flush()} />
    </View>}
    {progress.confirm && <Modal transparent onRequestClose={stay}>
      <View className="flex-1 items-center justify-center bg-black/70">
        <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
          style={{ maxWidth: '80%', padding: 28, gap: 20, backgroundColor: '#171719', borderRadius: 16 }}>
          <Text accessibilityRole="header" className="text-ink text-2xl">{t(progress.feedback.title)}</Text>
          <Text accessibilityRole="alert" className="text-ink text-xl">{t(progress.feedback.message)}</Text>
          <Action label={t(progress.feedback.retry)} disabled={progress.exiting} preferred primary press={() => void back()} />
          <Action label={t(progress.feedback.leave)} disabled={progress.exiting} press={() => void back(true)} />
          <Action label={t('reader:stay')} disabled={progress.exiting} press={stay} />
        </TVFocusGuideView>
      </View>
    </Modal>}
    {drawer && location && <ReaderContents chapters={chapters} location={location} close={closeContents}
      go={target => {
        closeContents();
        turning.current = true; setBusy(true); setPhase({ stage: 'rendering' });
        surface.current?.go(target);
      }} />}
    <Animated.View style={{ gap: 10, opacity }}>
      {Platform.OS === 'ios' && book.format === 'epub' && <Text className="text-secondary text-lg">{t('reader:simplified')}</Text>}
      <View className="flex-row flex-wrap gap-3 items-center">
        <NavigationAction ref={footerRef} label={t('library:backToBooks')} press={() => void back()} />
        <Action label={t('library:previousPage')} disabled={!previous || locked} press={() => turn(-1)} />
        <Action label={t('library:nextPage')} disabled={!next || locked} press={() => turn(1)} />
        <Action label={t('library:readerContents')} disabled={!location || locked} press={() => setDrawer(true)} />
      </View>
      <View className="flex-row flex-wrap gap-3 items-center">
        {themeable && <Action label={t('reader:paperChoice', { name: t(paper === 'light' ? 'reader:white' : paper === 'dark' ? 'reader:dark' : 'reader:sepia') })}
          disabled={!location || !!prompt || !!failed} pending={locked} press={() => {
            const nextPaper = readingThemes[(readingThemes.indexOf(paper) + 1) % readingThemes.length]!;
            theme.update(nextPaper); repaint({ paper: nextPaper });
          }} />}
        <TVChoices label={t('reader:layout')} selected={[layout.value]} disabled={!location || locked}
          choices={[{ value: 'auto', label: t('common:automatic') }, { value: 'single', label: t('reader:single') },
            { value: 'paired', label: t('reader:paired') }]}
          choose={value => {
            if (value !== 'single' && value !== 'auto' && value !== 'paired') return;
            layout.update(value); repaint({ paired: spreadsEnabled(value, width, height, available) });
          }} />
        <TVChoices label={t('reader:direction')} selected={[override ?? 'auto']} disabled={!location || locked}
          choices={[{ value: 'auto', label: t('reader:publication') }, { value: 'ltr', label: t('reader:ltr') },
            { value: 'rtl', label: t('reader:rtl') }]}
          choose={value => {
            const next = value === 'rtl' || value === 'ltr' ? value : undefined;
            setOverride(next); setDirectionError(false);
            repaint({ direction: next ?? book.readingDirection });
            void rememberDirection(next).catch(() => setDirectionError(true));
          }} />
      </View>
    </Animated.View>
  </View>;
}
