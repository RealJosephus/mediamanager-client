import { adjacentProgram, channelLabel, offsetChanges, programTags, programTime, useGuideGrid, type LiveGuide, type Placement } from '@mediamanager/app-state/live-tv';
import { useInterfaceDirection, useMessages } from '@mediamanager/i18n/react';
import { useLayoutEffect, useRef, useState, type ComponentRef } from 'react';
import { Text } from './LocalizedText';
import { findNodeHandle, Image, Pressable, ScrollView, StyleSheet, useWindowDimensions, View, type PressableInstance } from 'react-native';

const laneHeight = 94, channelWidth = 240;
const styles = StyleSheet.create({
  frame: { flex: 1, backgroundColor: '#121212', borderWidth: 1, borderColor: '#262628', borderRadius: 16, padding: 8, gap: 6 },
  row: { flexDirection: 'row', alignItems: 'stretch' },
  track: { overflow: 'hidden', flex: 1 },
  channel: { width: channelWidth, backgroundColor: '#121212', justifyContent: 'center', paddingHorizontal: 14, borderRadius: 10, borderEndWidth: 1, borderColor: '#262628' },
  cell: { position: 'absolute', justifyContent: 'center', overflow: 'hidden', borderRadius: 10, height: laneHeight - 6,
    borderWidth: 1, borderColor: '#262628', backgroundColor: '#1A1A1C' },
  selected: { backgroundColor: '#FFFFFF', borderColor: '#FFFFFF' },
  title: { fontSize: 24, color: '#F5F5F7', fontWeight: '600' },
  axis: { color: '#A1A1A6', fontSize: 20, fontVariant: ['tabular-nums'], padding: 6 },
  ink: { color: '#0A0A0A' },
  logo: { width: '100%', height: 54 },
  smallLogo: { height: 34 },
  badges: { flexDirection: 'row', gap: 6, marginTop: 6 },
  badge: { color: '#A1A1A6', fontSize: 17, borderRadius: 5, paddingHorizontal: 7, borderWidth: 1, borderColor: 'rgba(255, 255, 255, 0.22)' },
  now: { position: 'absolute', bottom: 0, width: 10, height: 10, borderRadius: 5, backgroundColor: '#FFF' },
  elapsed: { position: 'absolute', bottom: 0, start: 0, height: 4 },
});

const key = (row: number, item?: Placement) => row + ':' + (item?.program.id ?? '');

function ChannelTitle({ channel, style, focused }: {
  channel: LiveGuide['channels'][number]; style: LiveGuide['guideChannelStyle']; focused: boolean;
}) {
  const [failed, setFailed] = useState<string>();
  const logo = style !== 'name' && channel.logoUrl !== failed ? channel.logoUrl : undefined;
  const label = logo && style !== 'both' ? channel.number : channelLabel(channel);
  return <>
    {logo && <Image accessible={false} source={{ uri: logo }} resizeMode="contain" onError={() => setFailed(logo)}
      style={[styles.logo, style === 'both' && styles.smallLogo]} />}
    {!!label && <Text style={[styles.title, focused && styles.ink]} numberOfLines={logo ? 1 : 2}>{label}</Text>}
  </>;
}

export function ProgramGrid({ guide }: { guide: LiveGuide }) {
  const { rows, ticks, now } = useGuideGrid(guide);
  const t = useMessages(), { width } = useWindowDimensions();
  const slot = width * .19, span = ticks.length * slot;
  const rtl = useInterfaceDirection() === 'rtl';
  const [offset, setOffset] = useState(0);
  const rail = useRef<ComponentRef<typeof ScrollView>>(null);
  const [viewport, setViewport] = useState(0);
  const nodes = useRef(new Map<string, PressableInstance>());
  const [targets, setTargets] = useState(new Map<string, number>());
  const [focus, setFocus] = useState<{ row: number; item?: Placement; time?: number }>();
  const bind = (id: string) => (node: PressableInstance | null) => {
    if (node) nodes.current.set(id, node);
    else nodes.current.delete(id);
  };
  useLayoutEffect(() => {
    const handles = new Map<string, number>();
    nodes.current.forEach((node, id) => {
      const handle = findNodeHandle(node);
      if (handle != null) handles.set(id, handle);
    });
    setTargets(handles);
    setFocus(undefined);
    rail.current?.scrollTo({ x: rtl ? Math.max(0, span - viewport) : 0, animated: false });
  }, [rows, rtl, span, viewport]);

  const target = (row: number, cell?: Placement) => targets.get(key(row, cell));
  function neighbors(row: number, item?: Placement) {
    const cells = rows[row]!.cells, current = item ? cells.indexOf(item) : -1;
    const time = focus?.row === row && focus.item === item && focus.time !== undefined
      ? focus.time : item && (item.first + item.last) / 2;
    const vertical = (dest: number) => rows[dest] && target(dest, time === undefined ? undefined : adjacentProgram(rows[dest]!.cells, time));
    const previous = current < 0 ? undefined : target(row, cells[current - 1]);
    const next = cells[current + 1] ? target(row, cells[current + 1]) : undefined;
    return { nextFocusUp: vertical(row - 1), nextFocusDown: vertical(row + 1),
      nextFocusLeft: rtl ? next : previous, nextFocusRight: rtl ? previous : next };
  }
  function select(row: number, item?: Placement) {
    setFocus(old => {
      const carried = old?.time !== undefined && Math.abs(row - old.row) === 1 && adjacentProgram(rows[row]!.cells, old.time) === item;
      return { row, item, time: carried ? old.time : item && (item.first + item.last) / 2 };
    });
    if (!item || viewport <= 0) return;
    const start = item.left * span / 100, end = start + item.width * span / 100;
    const current = rtl ? span - viewport - offset : offset;
    const left = Math.max(0, Math.min(start, Math.max(current, end - viewport), span - viewport));
    rail.current?.scrollTo({ x: rtl ? Math.max(0, span - viewport - left) : left, animated: false });
  }

  if (!rows.length) return <Text className="text-secondary text-lg">{t(guide.favorites ? 'library:noFavoriteChannels' : 'library:noLiveChannels')}</Text>;
  const selected = focus?.item?.program;
  const changes = offsetChanges(guide.startIso, guide.endIso);
  const zone = guide.formats.time.formatToParts(Date.parse(guide.startIso)).find(part => part.type === 'timeZoneName')?.value;
  return <View style={styles.frame}>
    <Text numberOfLines={1} accessibilityLiveRegion="polite" style={styles.title}>
      {selected && [selected.title, programTime(guide, selected, true), ...programTags(selected).map(k => t(k))].join(' · ')}
    </Text>
    <View style={styles.row}>
      <Text numberOfLines={1} style={[styles.axis, { width: channelWidth }]}>{!changes && zone}</Text>
      <View style={{ flexGrow: 1, flexBasis: 0, overflow: 'hidden' }}>
        <View style={[styles.row, { width: span, transform: [{ translateX: rtl ? span - viewport - offset : -offset }] }]}>
          {ticks.map(tick => <Text numberOfLines={1} key={tick} style={[styles.axis, { width: slot }]}>{(changes ? guide.formats.time : guide.formats.wall).format(tick)}</Text>)}
          {now !== undefined && <View pointerEvents="none" style={[styles.now, { start: now * span / 100 - 5 }]} />}
        </View>
      </View>
    </View>
    <ScrollView removeClippedSubviews={false} contentContainerStyle={styles.row}>
      <View>{rows.map(({ channel, lanes }, i) => <Pressable key={channel.id} ref={bind(key(i))} {...neighbors(i)}
        accessibilityRole="button" accessibilityLabel={channelLabel(channel)} onFocus={() => select(i)}
        onPress={() => guide.setChannel(channel)}
        style={({ focused }) => [styles.channel, { height: lanes * laneHeight }, focused && styles.selected]}>
        {({ focused }) => <ChannelTitle channel={channel} style={guide.guideChannelStyle} focused={focused} />}
      </Pressable>)}</View>
      <ScrollView horizontal ref={rail} style={styles.track} removeClippedSubviews={false} showsHorizontalScrollIndicator={false}
        onLayout={event => setViewport(event.nativeEvent.layout.width)}
        scrollEventThrottle={16} onScroll={event => setOffset(event.nativeEvent.contentOffset.x)}>
        <View style={{ width: span }}>
          {rows.map(({ channel, cells, lanes }, i) => <View key={channel.id} style={{ height: lanes * laneHeight }}>
            {!guide.loading && !guide.error && !cells.length && <Text style={styles.axis}>{t('library:noGuidePrograms')}</Text>}
            {cells.map(item => {
              const { program, lane, left, width: proportion } = item;
              const cellWidth = span * proportion / 100, tags = programTags(program).map(id => t(id));
              return <Pressable key={program.id} ref={bind(key(i, item))} {...neighbors(i, item)} accessibilityRole="button"
                accessibilityLabel={[programTime(guide, program), ...tags, program.title].join(' · ')}
                onFocus={() => select(i, item)} onPress={() => guide.chooseProgram(program)}
                style={({ focused }) => [styles.cell, { start: span * left / 100, top: laneHeight * lane, width: cellWidth }, focused && styles.selected]}>
                {({ focused }) => cellWidth < 44 ? null : <>
                  <View style={{ paddingHorizontal: 10 }}>
                    <Text style={[styles.title, focused && styles.ink]} numberOfLines={1}>{program.title}</Text>
                    <View style={styles.badges}>{tags.map(tag => <Text key={tag} numberOfLines={1}
                      style={[styles.badge, focused && styles.ink, focused && { borderColor: '#0A0A0A40' }]}>{tag}</Text>)}</View>
                  </View>
                  {guide.clock >= item.first && guide.clock < item.last && <View style={[styles.elapsed, {
                    width: cellWidth * (guide.clock - item.first) / (item.last - item.first), backgroundColor: focused ? '#0A0A0A' : '#FFF',
                  }]} />}
                </>}
              </Pressable>;
            })}
          </View>)}
        </View>
      </ScrollView>
    </ScrollView>
  </View>;
}
