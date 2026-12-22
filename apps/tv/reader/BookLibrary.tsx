import { accountChoices } from '@mediamanager/app-state/accounts';
import type { LibraryBook, LibraryPage } from '@mediamanager/app-state/library';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { FlashList } from '@shopify/flash-list';
import { useEffect, useRef, useState } from 'react';
import { Text } from '../LocalizedText';
import { BackHandler, Image, Pressable, StyleSheet, TextInput, useWindowDimensions, View } from 'react-native';
import { useMessages } from '@mediamanager/i18n/react';
import { Icon } from '../Icon';
import { styles, televisionGrid } from '../TVCard';
import { Action, LibraryHeading } from '../Action';
import type { openLibrary } from '../library';
import { BookReader, type Insets } from './BookReader';

type Hub = Pick<Awaited<ReturnType<typeof openLibrary>>, 'browseSlotBooks' | 'bookManifest' | 'setReadingDirection' | 'reportBookProgress' | 'readPreference' | 'writePreference'>;
type Props = { initialBook?: string; hub: Hub; slots: readonly ConnectionSlot[]; currentSlot?: string; insets: Insets; close(): void };

export function BookLibrary(props: Props) {
  const [selected, setSelected] = useState(props.currentSlot);
  const slot = props.slots.find(entry => entry.slotId === selected) ?? props.slots[0];
  return slot ? <Shelf key={slot.slotId} {...props} slot={slot} choose={setSelected} /> : null;
}

function Shelf({ hub, initialBook, slot, slots, insets, close, choose }: Props & { slot: ConnectionSlot; choose(id: string): void }) {
  const t = useMessages(), { width } = useWindowDimensions();
  const grid = televisionGrid('poster', width - 2 * insets.paddingHorizontal);
  const [draft, setDraft] = useState(''), [query, setQuery] = useState('');
  const [page, setPage] = useState<LibraryPage>(), [book, setBook] = useState<LibraryBook>();
  const [busy, setBusy] = useState(true), [failed, setFailed] = useState(false);
  const returning = useRef(''), generation = useRef(0);
  const { slotId } = slot;

  async function run<T>(load: () => Promise<T>, apply: (result: T) => void) {
    const request = ++generation.current;
    setBusy(true); setFailed(false);
    try { const result = await load(); if (request === generation.current) apply(result); }
    catch { if (request === generation.current) setFailed(true); }
    finally { if (request === generation.current) setBusy(false); }
  }
  function browse(offset = 0) {
    void run(() => hub.browseSlotBooks(slotId, query, offset), result => setPage(current => ({
      ...result, entries: offset ? [...new Map([...(current?.entries ?? []), ...result.entries].map(entry => [entry.id, entry])).values()] : result.entries,
    })));
  }
  function requestBook() {
    if (initialBook) void run(() => hub.bookManifest(initialBook, slotId), setBook);
    else browse();
  }
  useEffect(() => {
    returning.current = ''; setPage(undefined); requestBook();
    return () => { ++generation.current; };
  }, [hub, slotId, query, initialBook]);
  useEffect(() => {
    if (book) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { close(); return true; });
    return () => subscription.remove();
  }, [book, close]);
  useEffect(() => {
    if (!book) return;
    const revoke = () => {
      setBook(current => current === book ? undefined : current);
      if (initialBook) close();
    };
    if (book.signal.aborted) { revoke(); return; }
    book.signal.addEventListener('abort', revoke);
    return () => book.signal.removeEventListener('abort', revoke);
  }, [book, close, initialBook]);
  if (book && !book.signal.aborted) return <BookReader preferences={hub} key={book.readingId} book={book} insets={insets} close={initialBook ? close : () => setBook(undefined)}
    rememberDirection={value => hub.setReadingDirection(book.id, value, slotId, book.readingId)}
    save={progress => hub.reportBookProgress(book.id, progress, slotId, book.readingId)} />;

  const index = Math.max(0, page?.entries.findIndex(entry => entry.id === returning.current) ?? 0);
  return <View style={insets} className="flex-1 gap-3 bg-canvas">
    <LibraryHeading title={t('library:books')} label={t('reader:library')} back={close} />
    <View className="flex-row flex-wrap gap-2">{accountChoices(slots).map(({ value, label }) => <Action key={value}
      label={label} checked={value === slotId}
      press={() => choose(value)} />)}</View>
    <TextInput className="bg-stage text-ink rounded-lg p-2 text-xl border-2 border-transparent focus:border-white" accessibilityLabel={t('library:searchBooks')} placeholder={t('library:searchBooks')}
      value={draft} onChangeText={setDraft} onSubmitEditing={() => setQuery(draft.trim())} />
    {failed && <View className="flex-row items-center gap-3">
      <Text accessibilityRole="alert" className="text-ink text-lg">{t('reader:requestError')}</Text>
      <Action label={t('reader:reload')} press={requestBook} />
    </View>}
    {busy && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
    {page && <FlashList data={page.entries} numColumns={grid.count} initialScrollIndex={page.entries.length ? index : undefined}
      keyExtractor={item => item.id} drawDistance={480}
      ListEmptyComponent={<Text className="text-secondary text-lg">{t('library:noBooks')}</Text>}
      ListFooterComponent={page.next == null ? undefined : <Action label={t('library:loadMoreBooks')} disabled={busy} press={() => browse(page.next!)} />}
      renderItem={({ item, target, index: row }) => <Cover item={item} size={grid.size} live={target === 'Cell'} preferred={row === index}
        open={() => {
          returning.current = item.id;
          void run(() => hub.bookManifest(item.id, slotId), setBook);
        }} />} />}
  </View>;
}

function Cover({ item, live, preferred, open, size }: {
  item: LibraryPage['entries'][number]; size: number; live: boolean; preferred: boolean; open(): void;
}) {
  const [broken, setBroken] = useState<string>();
  return <Pressable focusable={live} accessibilityRole="button" accessibilityLabel={item.title}
    hasTVPreferredFocus={live && preferred} onPress={open}
    style={({ focused }) => [{ width: size, marginVertical: 12, marginHorizontal: 8 }, focused && styles.focused]}>
    <View style={[styles.frame, { width: size, aspectRatio: 2 / 3 }]}>
      {live && item.posterUrl && broken !== item.posterUrl ? <Image source={{ uri: item.posterUrl }} resizeMode="cover"
        accessible={false} onError={() => setBroken(item.posterUrl)} style={StyleSheet.absoluteFill} /> :
        <Icon name="book-open" size={40} color="#a1a1a6" />}
    </View>
    <Text numberOfLines={1} style={styles.title}>{item.title}</Text>
  </Pressable>;
}
