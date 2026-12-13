import type { LibraryBook, LibraryPage } from '@mediamanager/app-state/library';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { FlashList } from '@shopify/flash-list';
import { useEffect, useRef, useState } from 'react';
import { BackHandler, Pressable, Text, TextInput, View } from 'react-native';
import { Action } from '../Action';
import type { openLibrary } from '../library';
import { BookReader, type Insets } from './BookReader';

type Hub = Pick<Awaited<ReturnType<typeof openLibrary>>, 'browseSlotBooks' | 'bookManifest' | 'reportBookProgress' | 'readPreference' | 'writePreference'>;
type Props = { initialBook?: string; hub: Hub; slots: readonly ConnectionSlot[]; currentSlot?: string; insets: Insets; close(): void };

export function BookLibrary(props: Props) {
  const [selected, setSelected] = useState(props.currentSlot);
  const slot = props.slots.find(entry => entry.slotId === selected) ?? props.slots[0];
  return slot ? <Shelf key={slot.slotId} {...props} slot={slot} choose={setSelected} /> : null;
}

function Shelf({ hub, initialBook, slot, slots, insets, close, choose }: Props & { slot: ConnectionSlot; choose(id: string): void }) {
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
  if (book) return <BookReader preferences={hub} key={book.id} book={book} insets={insets} close={initialBook ? close : () => setBook(undefined)}
    save={progress => hub.reportBookProgress(book.id, progress, slotId)} />;

  const index = Math.max(0, page?.entries.findIndex(entry => entry.id === returning.current) ?? 0);
  return <View style={insets} className="flex-1 gap-3 bg-canvas">
    <View className="flex-row items-center gap-3">
      <Text accessibilityRole="header" className="flex-1 text-ink text-4xl font-semibold">Books</Text>
      <Action label="Back to library" press={close} />
    </View>
    <View className="flex-row flex-wrap gap-2">{slots.map(source => <Action key={source.slotId}
      label={[source.serverName, source.username].filter(Boolean).join(' · ')} checked={source.slotId === slotId}
      press={() => choose(source.slotId)} />)}</View>
    <TextInput className="bg-stage text-ink rounded-lg p-2 text-xl border-2 border-transparent focus:border-white" accessibilityLabel="Search books" placeholder="Search books"
      value={draft} onChangeText={setDraft} onSubmitEditing={() => setQuery(draft.trim())} />
    {failed && <View className="flex-row items-center gap-3">
      <Text accessibilityRole="alert" className="text-ink text-lg">The book request failed.</Text>
      <Action label="Reload books" press={requestBook} />
    </View>}
    {busy && <Text className="text-secondary text-lg">Loading…</Text>}
    {page && <FlashList data={page.entries} initialScrollIndex={page.entries.length ? index : undefined}
      keyExtractor={item => item.id} drawDistance={480}
      ListEmptyComponent={<Text className="text-secondary text-lg">No books found.</Text>}
      ListFooterComponent={page.next == null ? undefined : <Action label="Load more books" disabled={busy} press={() => browse(page.next!)} />}
      renderItem={({ item, target, index: row }) => <Pressable focusable={target === 'Cell'} accessibilityRole="button"
        accessibilityLabel={item.title} hasTVPreferredFocus={target === 'Cell' && row === index}
        className="my-1 rounded-lg bg-stage px-4 py-2 border-2 border-transparent focus:border-white" onPress={() => {
          returning.current = item.id;
          void run(() => hub.bookManifest(item.id, slotId), setBook);
        }}><Text numberOfLines={1} className="text-ink text-xl">{item.title}</Text></Pressable>} />}
  </View>;
}
