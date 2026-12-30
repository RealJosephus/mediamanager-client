import { accountChoices } from '@mediamanager/app-state/accounts';
import type { EditMetadata } from '@mediamanager/app-state/admin';
import { useLibraryPath } from '@mediamanager/app-state/library-path';
import type { LibraryBook, LibraryPage } from '@mediamanager/app-state/library';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { FlashList } from '@shopify/flash-list';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Text } from '../LocalizedText';
import { BackHandler, Image, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { useMessages } from '@mediamanager/i18n/react';
import { Icon } from '../Icon';
import { styles, televisionGrid } from '../TVCard';
import { Action, BrowseSearch, LibraryHeading, PageFooter } from '../Action';
import type { openLibrary } from '../library';
import { BookReader, type Insets } from './BookReader';

type Hub = Pick<Awaited<ReturnType<typeof openLibrary>>, 'browseSlotBooks' | 'bookManifest' | 'setReadingDirection' | 'reportBookProgress' | 'readPreference' | 'writePreference'>;
type Props = { initialBook?: string; hub: Hub; slots: readonly ConnectionSlot[]; currentSlot?: string; insets: Insets;
  editMetadata: EditMetadata; editor?: ReactNode; close(): void };
const shelfRoot = () => ({ search: '' });

export function BookLibrary(props: Props) {
  const [selected, setSelected] = useState(props.currentSlot);
  const slot = props.slots.find(entry => entry.slotId === (props.initialBook ? props.currentSlot : selected))
    ?? (props.initialBook ? undefined : props.slots[0]);
  useEffect(() => { if (!slot) props.close(); }, [slot, props.close]);
  return slot ? <Shelf key={slot.slotId} {...props} slot={slot} choose={setSelected} /> : null;
}

function Shelf({ hub, initialBook, slot, slots, insets, close, choose, editMetadata, editor }: Props & { slot: ConnectionSlot; choose(id: string): void }) {
  const t = useMessages(), { width } = useWindowDimensions();
  const grid = televisionGrid('poster', width - 2 * insets.paddingHorizontal);
  const [book, setBook] = useState<LibraryBook>();
  const [busy, setBusy] = useState(!!initialBook), [failed, setFailed] = useState(false);
  const returning = useRef(''), generation = useRef(0);
  const { slotId } = slot;
  const load = useCallback(({ search }: ReturnType<typeof shelfRoot>, offset: number, signal: AbortSignal) =>
    hub.browseSlotBooks(slotId, search, offset, signal), [hub, slotId]);
  const editing = !!editor;
  const { browse, page } = useLibraryPath(slotId, shelfRoot, load, !initialBook, undefined, editing);

  async function requestBook(id: string) {
    returning.current = id;
    const request = ++generation.current;
    setBusy(true); setFailed(false);
    try { const result = await hub.bookManifest(id, slotId); if (request === generation.current) setBook(result); }
    catch { if (request === generation.current) setFailed(true); }
    finally { if (request === generation.current) setBusy(false); }
  }
  useEffect(() => {
    returning.current = ''; setFailed(false);
    if (initialBook) void requestBook(initialBook);
    else setBusy(false);
    return () => { ++generation.current; };
  }, [hub, slotId, browse.route, initialBook]);
  useEffect(() => {
    if (book || editing) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { close(); return true; });
    return () => subscription.remove();
  }, [book, close, editing]);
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
  if (editor) return editor;
  if (book && !book.signal.aborted) return <BookReader preferences={hub} key={book.readingId} book={book} insets={insets} close={initialBook ? close : () => setBook(undefined)}
    rememberDirection={value => hub.setReadingDirection(book.id, value, slotId, book.readingId)}
    save={progress => hub.reportBookProgress(book.id, progress, slotId, book.readingId)} />;

  const index = Math.max(0, page.entries.findIndex(entry => entry.id === returning.current));
  return <View style={insets} className="flex-1 gap-3 bg-canvas">
    <LibraryHeading title={t('library:books')} label={t('reader:library')} back={close} />
    {!initialBook && <View className="flex-row flex-wrap gap-2">{accountChoices(slots).map(({ value, label }) => <Action key={value}
      label={label} checked={value === slotId}
      press={() => choose(value)} />)}</View>}
    {!initialBook && <BrowseSearch label={t('library:searchBooks')} draft={browse.draft} change={browse.setDraft}
      query={browse.route.search} search={browse.search} />}
    {failed && <View className="flex-row items-center gap-3">
      <Text accessibilityRole="alert" className="text-ink text-lg">{t('reader:requestError')}</Text>
      <Action label={t('reader:reload')} press={() => void requestBook(returning.current)} />
    </View>}
    {busy && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
    {!initialBook && <FlashList key={browse.route.search} data={page.entries} numColumns={grid.count} initialScrollIndex={page.entries.length ? index : undefined}
      keyExtractor={item => item.id} drawDistance={480}
      ListEmptyComponent={browse.loading || browse.failed || browse.canLoadMore ? undefined : <Text className="text-secondary text-lg">{t('library:noBooks')}</Text>}
      ListFooterComponent={<PageFooter more={browse.canLoadMore} moreLabel={t('library:loadMoreBooks')} loading={browse.loading}
        load={browse.loadMore} retry={browse.retry} error={browse.failed ? t('reader:requestError') : undefined} />}
      renderItem={({ item, target, index: row }) => {
        const edit = editMetadata(slotId, item.metadataPage, item.title, item.metadataPageLabel);
        return <View style={{ width: grid.size + 16 }}>
          <Cover item={item} size={grid.size} live={target === 'Cell'} preferred={row === index}
            open={() => { if (!busy) void requestBook(item.id); }} />
          {edit && target === 'Cell' && <Action label={item.metadataPageLabel || t('catalog:editMetadata')} disabled={busy} press={() => {
            returning.current = item.id;
            setFailed(false);
            edit();
          }} />}
        </View>;
      }} />}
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
