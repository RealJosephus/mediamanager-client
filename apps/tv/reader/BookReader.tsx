import { usePreference, type PreferenceStore } from '@mediamanager/app-state/preferences';
import { useMessages } from '@mediamanager/i18n/react';
import { readingThemes, type ReadingTheme } from '@mediamanager/app-state/reading';
import type { LibraryBook } from '@mediamanager/app-state/library';
import type { SourceBookProgressInput } from '@mediamanager/plugin-sdk';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTvOverlay } from '../useTvOverlay';
import { Animated, AppState, BackHandler, findNodeHandle, Pressable, Text, TextInput, TVFocusGuideView, useTVEventHandler, View, type PressableInstance } from 'react-native';
import { Action } from '../Action';
import { BookSurface, type SurfaceHandle } from './BookSurface';
import { bookProgress, type Location, type ReaderEvent } from './session';

export type Insets = { paddingHorizontal: number; paddingVertical: number };

export function BookReader({ book, insets, save, close, preferences }: {
  preferences: PreferenceStore;
  book: LibraryBook; insets: Insets; save(progress: SourceBookProgressInput): Promise<void>; close(): void;
}) {
  const [reports] = useState(() => bookProgress(save));
  const surface = useRef<SurfaceHandle>(null), pageFocused = useRef(false), turning = useRef(false);
  const mounted = useRef(true), leaving = useRef(false), discard = useRef(false), accepted = useRef<Location | undefined>(undefined);
  const [location, setLocation] = useState<Location>(), [finished, setFinished] = useState(!!book.finished);
  const [excerpt, setExcerpt] = useState('');
  const [failed, setFailed] = useState(false), [saveError, setSaveError] = useState(false);
  const [password, setPassword] = useState(''), [prompt, setPrompt] = useState<'first' | 'wrong'>();
  const [attempt, setAttempt] = useState(0), [busy, setBusy] = useState(true);
  const t = useMessages();
  const theme = usePreference(preferences, 'reader_theme', 'light');
  const paper = theme.value;
  const initialPaper = useRef<ReadingTheme>('light');
  if (!surface.current && theme.loaded) initialPaper.current = paper;
  const [initial, setInitial] = useState(book);
  const [footerEntry, setFooterEntry] = useState<number>();
  const footerRef = useCallback((button: PressableInstance | null) => {
    setFooterEntry(button ? findNodeHandle(button) ?? undefined : undefined);
  }, []);

  const flush = useCallback(async () => {
    try { await reports.flush(); if (mounted.current) setSaveError(false); return true; }
    catch { if (mounted.current) setSaveError(true); return false; }
  }, [reports]);
  const back = async () => {
    if (leaving.current) return;
    leaving.current = true;
    if (await flush()) { if (mounted.current) close(); }
    else leaving.current = false;
  };
  const backRef = useRef(back);
  backRef.current = back;
  useEffect(() => {
    mounted.current = true;
    const remote = BackHandler.addEventListener('hardwareBackPress', () => { void backRef.current(); return true; });
    const activity = AppState.addEventListener('change', state => { if (state !== 'active') void flush(); });
    return () => { mounted.current = false; remote.remove(); activity.remove(); if (!discard.current) void flush(); };
  }, [flush]);

  function event(value: ReaderEvent) {
    if (!mounted.current || leaving.current) return;
    const moved = turning.current;
    turning.current = false;
    setBusy(false);
    if (value.kind === 'error') { setFailed(true); return; }
    if (value.kind === 'password') { setPrompt(value.wrong ? 'wrong' : 'first'); return; }
    const next = value.location;
    accepted.current = next;
    setExcerpt(value.excerpt ?? '');
    setLocation(next);
    if (moved) { reports.remember(next, finished); void flush(); }
  }
  const previous = location && ('page' in location ? location.page > 0 : location.previous);
  const next = location && ('page' in location ? location.page + 1 < location.count : location.next);
  function turn(direction: -1 | 1) {
    if (busy || failed || leaving.current || turning.current || !(direction > 0 ? next : previous) || !surface.current) return;
    turning.current = true; setBusy(true);
    surface.current.turn(direction);
  }
  const [reading, setReading] = useState(false);
  const { opacity, wake } = useTvOverlay(reading && !busy && !failed && !prompt && !saveError ? book.id : undefined);
  useTVEventHandler(event => {
    wake();
    if (!pageFocused.current || (event.eventKeyAction != null && Number(event.eventKeyAction) === 0)) return;
    if (event.eventType === 'right' || event.eventType === 'swipeRight') turn(1);
    if (event.eventType === 'left' || event.eventType === 'swipeLeft') turn(-1);
  });
  function unlock(value = password) {
    if (!value || !prompt) return;
    setPrompt(undefined); setBusy(true);
    surface.current?.unlock(value); setPassword('');
  }
  function retry() {
    initialPaper.current = paper;
    const last = accepted.current;
    if (last) setInitial({ ...book, position: 'page' in last ? last.page : last.fraction });
    setFailed(false); setBusy(true); setAttempt(value => value + 1);
  }
  const status = location && ('page' in location ? `Page ${location.page + 1} of ${location.count}` : `${Math.round(location.fraction * 100)}% read`);
  return <View style={insets} className="flex-1 gap-2 bg-canvas">
    <Animated.View style={{ flexDirection: "row", alignItems: "center", gap: 12, opacity }}>
      <Text accessibilityRole="header" numberOfLines={1} className="flex-1 text-ink text-2xl font-semibold">{book.title}</Text>
      <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{busy ? 'Loading…' : status}</Text>
    </Animated.View>
    <TVFocusGuideView trapFocusLeft trapFocusRight style={{ flex: 1 }}>
      <Pressable focusable={!prompt && !failed} accessible accessibilityRole="button" accessibilityLabel={excerpt ? 'Reading page · ' + excerpt : 'Reading page'}
        hasTVPreferredFocus={!prompt && !failed} onFocus={() => { pageFocused.current = true; setReading(true); }} onBlur={() => { pageFocused.current = false; setReading(false); }}
        nextFocusDown={footerEntry}
        onPress={() => turn(1)} className="flex-1 overflow-hidden rounded-lg border-2 border-transparent focus:border-white bg-stage">
        <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flex: 1 }}>
          {theme.loaded && <BookSurface key={attempt} ref={surface} book={initial} initialPaper={initialPaper.current} event={event} />}
        </View>
      </Pressable>
    </TVFocusGuideView>
    {prompt && <View className="gap-2">
      <Text className="text-ink text-lg">{prompt === 'wrong' ? 'Incorrect PDF password' : 'PDF password'}</Text>
      <View className="flex-row items-center gap-2">
        <Action label="Open PDF" press={() => unlock()} disabled={!password} />
        <TextInput accessibilityLabel="PDF password" secureTextEntry autoFocus autoCapitalize="none" autoCorrect={false} value={password}
          returnKeyType="go" submitBehavior="blurAndSubmit" onChangeText={setPassword} onSubmitEditing={e => unlock(e.nativeEvent.text)}
          className="flex-1 bg-stage text-ink rounded-lg p-2 text-lg border-2 border-transparent focus:border-white" />
      </View>
    </View>}
    {failed && <View className="flex-row gap-3 items-center">
      <Text accessibilityRole="alert" className="text-ink text-lg">This page could not be opened.</Text>
      <Action label="Reopen book" preferred press={retry} />
    </View>}
    {theme.failed && <Text accessibilityRole="alert" className="text-ink">{t('common:preferenceError')}</Text>}
    {saveError && <View className="flex-row gap-3 items-center">
      <Text accessibilityRole="alert" className="text-ink text-lg">Reading progress could not be saved.</Text>
      <Action label="Retry save" press={() => void flush()} />
      <Action label="Leave without saving" press={() => { discard.current = true; leaving.current = true; close(); }} />
    </View>}
    <Animated.View style={{ flexDirection: "row", gap: 8, opacity }}>
      <Action ref={footerRef} label="Back to books" press={() => void back()} />
      <Action label="Previous page" disabled={!previous || !!prompt || failed} press={() => turn(-1)} />
      <Action label="Next page" disabled={!next || !!prompt || failed} press={() => turn(1)} />
      {(book.format === 'epub' || book.format === 'pdf') && !failed && location && !prompt &&
        <Action label={'Paper · ' + ({ light: 'White', sepia: 'Sepia', dark: 'Dark' })[paper]} press={() => {
          if (busy || !surface.current) return;
          const nextPaper = readingThemes[(readingThemes.indexOf(paper) + 1) % readingThemes.length]!;
          setBusy(true); theme.update(nextPaper);
          surface.current.paper(nextPaper);
        }} />}
      <Action label={finished ? 'Finished' : 'Mark as read'} disabled={!location || finished || busy || failed} press={() => {
        if (location) { setFinished(true); reports.remember(location, true); void flush(); }
      }} />
    </Animated.View>
  </View>;
}
