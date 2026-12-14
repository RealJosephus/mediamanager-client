import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Text } from './LocalizedText';
import { Image, Linking, Pressable, type PressableInstance, ScrollView, StyleSheet, TVFocusGuideView, View, useWindowDimensions } from 'react-native';
import { Modal } from './LocalizedModal';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { FlashList } from '@shopify/flash-list';
import { diagnosticValue, formatMeasurement, formatPlaybackTime, i18n, preferredTracks, type TrackPreferences } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { discoveryVideo, useDiscoverySeasons, displayTrack, editionFor, finishTime, mediaBadges, playbackSourceChoices, resumeAt, useExtra, useVideoPreferences,
  useWatchHistory, type EpisodeContext, type Preselection } from '@mediamanager/app-state/video';
import type { LibraryEpisode, LibraryMovie, LibrarySeries, MergedCatalogEntry, MergedSourceRef } from '@mediamanager/app-state/library';
import type { SourceCatalogDetail, SourceDisplaySettings, SourceMediaCard, SourceVideoExtra } from '@mediamanager/plugin-sdk';
import { Action } from './Action';
import { TVChoices } from './PluginFields';
import { Icon } from './Icon';
import { styles } from './TVCard';
import type { openLibrary } from './library';

type Hub = Awaited<ReturnType<typeof openLibrary>>;
type Item = LibraryMovie | LibrarySeries;
type Open = (card: SourceMediaCard) => void;
export type VideoIssue = {
  stage: string; retry(): void; skip?(): void; transcode?(): void;
  problem?: ReturnType<typeof import('@mediamanager/app-state/video').playbackFailure>;
};
type Common = {
  hub: Hub; busy: boolean; context?: SourceDisplaySettings; error: string; close(): void;
  insets: { paddingHorizontal: number; paddingVertical: number }; name?: string; related: Open;
  alternatives?: MergedSourceRef[]; switchSource(source: MergedSourceRef): void;
  sourceName: import('@mediamanager/app-state/accounts').SourceName;
  formatLocale?: string; hourCycle?: 'auto' | 'h23' | 'h12';
};
type MovieProps = {
  trackPreferences: TrackPreferences;
  movie: LibraryMovie; history: boolean; add?(): void; watchTogether?(): void; groupMember?: boolean; groupBusy?: boolean; favorite(): void;
  play(position: number, options: Preselection): void; changeVersion(id: string): void; played(): void;
  showSpoiler(): void; next?(): void;
};
type ShowProps = {
  show: EpisodeContext; season(id: string): void; episode(id: string): void; selected?: string;
};

function code(t: ReturnType<typeof useMessages>, episode: LibraryMovie | LibraryEpisode) {
  const { seasonNumber: season, episodeNumber: number, episodeNumberEnd: end } = episode;
  if (number == null) return '';
  if (season == null) return t('library:episodeNumber', { episode: number });
  return end != null && end > number ? t('library:episodeRange', { season, episode: number, end }) :
    t('library:episodeCode', { season, episode: number });
}

function Panel({ title, children, close }: { title: string; children: ReactNode; close(): void }) {
  const t = useMessages();
  return <Modal transparent onRequestClose={close}>
    <View className="flex-1 items-center justify-center bg-black/70">
      <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
        style={[styles.modal, { width: '76%', maxHeight: '85%' }]}>
        <View className="flex-row gap-5 items-center">
          <Text className="flex-1 text-ink text-2xl font-semibold" accessibilityRole="header">{title}</Text>
          <Action label={t('common:close')} preferred press={close} />
        </View>
        <ScrollView contentContainerStyle={{ padding: 10, gap: 16 }}>{children}</ScrollView>
      </TVFocusGuideView>
    </View>
  </Modal>;
}

export function VideoFailure({ issue, close }: { issue: VideoIssue; close(): void }) {
  const t = useMessages();
  const problem = issue.problem;
  return <Panel close={close} title={problem ? typeof problem === 'string' ? t(problem) : t('diagnostics:mediaHttp', problem)
    : t(issue.stage === 'parts' ? 'library:partsUnavailable' :
    issue.stage === 'intros' ? 'library:introsUnavailable' : 'library:playError')}>
    <View className="flex-row flex-wrap gap-4">
      <Action primary label={t('common:retry')} press={issue.retry} />
      {issue.transcode && <Action label={t('library:tryTranscode')} press={issue.transcode} />}
      {issue.skip && <Action label={t(issue.stage === 'parts' ? 'library:playHere' : 'library:noIntro')} press={issue.skip} />}
    </View>
  </Panel>;
}

function Summary({ item, context, poster, end, formatLocale, hourCycle = 'auto' }: {
  item: Item | SourceCatalogDetail; context?: SourceDisplaySettings; poster: boolean; end: boolean; formatLocale?: string; hourCycle?: 'auto' | 'h23' | 'h12';
}) {
  const t = useMessages(), [broken, fail] = useState(false), [now, update] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => update(Date.now()), 30000); return () => clearInterval(timer); }, []);
  const movie = 'versions' in item ? item : undefined;
  const finish = movie && end ? finishTime(movie.duration, movie.position, formatLocale ?? i18n.resolvedLanguage ?? 'en-US', now, hourCycle) : undefined;
  const seasonCount = 'seasons' in item && item.seasons ? item.seasons.filter(row => row.number !== 0).length : 0;
  const parts = [item.year, seasonCount ? t('library:seasonCount', { count: seasonCount }) : '',
    'episodeCount' in item && item.episodeCount ? t('library:episodeCount', { count: item.episodeCount }) : '',
    item.contentRating, item.communityRating ? '★ ' + formatMeasurement(item.communityRating, formatLocale, 1) : '', ...(item.genres ?? []).slice(0, 3),
    'duration' in item && item.duration > 0 && formatPlaybackTime(item.duration), finish && t('library:endsAt', { time: finish })];
  const badges = movie ? mediaBadges(editionFor(movie)) : [];
  return <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 28 }}>
    {poster && item.posterUrl && <Image source={{ uri: item.posterUrl }} style={{ height: 210, width: 140, borderRadius: 12 }} />}
    <View className="flex-1 gap-3">
      {movie?.type === 'episode' && <Text className="text-secondary text-xl">{[movie.seriesName, code(t, movie)].filter(Boolean).join(' · ')}</Text>}
      {context?.logoAsTitle && item.logoUrl && !broken
        ? <Image accessibilityLabel={item.title} source={{ uri: item.logoUrl }} resizeMode="contain" onError={() => fail(true)}
          style={{ width: 340, height: 112 }} />
        : <Text accessibilityRole="header" style={{ fontSize: 44, fontWeight: '700', color: '#f5f5f7', letterSpacing: -1 }}>{item.title}</Text>}
      {!!parts.some(Boolean) && <Text className="text-ink text-xl">{parts.filter(Boolean).join(' · ')}</Text>}
      {badges.length > 0 && <View className="flex-row flex-wrap gap-3">{badges.map(badge => <Text key={badge}
        style={{ fontSize: 16, fontWeight: '600', backgroundColor: '#1a1a1c', borderColor: '#3a3a3c', color: '#e5e5ea', paddingHorizontal: 10,
          paddingVertical: 3, borderWidth: 1, borderRadius: 6 }}>{badge}</Text>)}</View>}
    </View>
  </View>;
}

function Synopsis({ text }: { text: string }) {
  const t = useMessages(), [long, overflow] = useState(false), [expanded, expand] = useState(false);
  if (!text) return null;
  return <View className="gap-3">
    <Text accessible={false} aria-hidden style={{ position: 'absolute', width: '100%', opacity: 0 }}
      onTextLayout={event => overflow(event.nativeEvent.lines.length > 3)} className="text-ink text-xl">{text}</Text>
    <Text className="text-ink text-xl" numberOfLines={expanded ? undefined : 3}>{text}</Text>
    {long && <View className="items-start"><Action label={t(expanded ? 'library:lessText' : 'library:moreText')}
      press={() => expand(!expanded)} /></View>}
  </View>;
}

function History({ hub, movie }: { hub: Hub; movie: LibraryMovie }) {
  const t = useMessages(), { page, loading, failed, expanded, toggle, load } = useWatchHistory(offset => hub.listWatchStates(movie, offset));
  return <View className="gap-4 items-start">
    <Action label={t('library:history')} icon="history" press={toggle} />
    {expanded && <>
      {page?.entries.map((entry, index) => <Text key={index} className="text-ink text-xl">
        {[entry.sourceLabel || t('library:historyOriginUnavailable'), entry.editionLabel || t('library:historyEditionUnavailable'),
          entry.playback && (entry.playback.played ? t('library:watched') : formatPlaybackTime(entry.playback.positionSeconds)),
          entry.favorite?.value && t('library:favorite')].filter(Boolean).join(' · ')}
      </Text>)}
      {page && !page.entries.length && <Text className="text-secondary text-xl">{t('library:noHistory')}</Text>}
      {failed && <Text accessibilityRole="alert" className="text-red-200 text-xl">{t('library:historyError')}</Text>}
      {loading && <Text className="text-ink text-xl">{t('library:loading')}</Text>}
      {(failed || page?.next != null) && <Action label={t(failed ? 'common:retry' : 'library:historyMore')} disabled={loading} press={() => void load()} />}
    </>}
  </View>;
}

function Thumb({ url, name, subtitle, person, open }: { url?: string; name: string; subtitle?: string; person?: boolean; open(): void }) {
  const [failed, fail] = useState(false);
  const width = person ? 156 : 258;
  return <Pressable onPress={open} accessibilityLabel={name} accessibilityRole="imagebutton"
    style={({ focused }) => [{ width, padding: 4, gap: 8 }, focused && styles.focused]}>
    <View style={[styles.frame, { width: width - 8, aspectRatio: person ? 1 : 16 / 9, borderRadius: person ? 90 : 12 }]}>
      {url && !failed ? <Image source={{ uri: url }} onError={() => fail(true)} style={StyleSheet.absoluteFill} />
        : <Icon name={person ? 'user' : 'film'} color="#a1a1a6" />}
    </View>
    <Text className="text-ink text-xl" numberOfLines={2}>{name}</Text>
    {!!subtitle && <Text className="text-secondary text-lg" numberOfLines={2}>{subtitle}</Text>}
  </Pressable>;
}

function Extra({ hub, id, slot, kind, title, open, optional }: { hub: Hub; id: string; slot: string; kind: SourceVideoExtra;
  title: string; open: Open; optional?: boolean }) {
  const t = useMessages(), page = useExtra(hub, slot, id, kind);
  if (!page.entries.length && (optional || !page.failed && !page.busy)) return null;
  return <View className="gap-2">
    <Text accessibilityRole="header" className="text-ink text-2xl font-semibold">{title}</Text>
    <ScrollView horizontal contentContainerStyle={styles.row}>
      {page.entries.map((entry, i) => <Thumb key={entry.id + i} url={entry.thumbUrl ?? entry.posterUrl} name={entry.title} open={() => open(entry)} />)}
      {page.busy && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
      {page.more && <Action label={t(page.failed ? 'common:retry' : 'home:more')} press={page.load} />}
    </ScrollView>
  </View>;
}

function RemoteTrailers({ item }: { item: Item | SourceCatalogDetail }) {
  const t = useMessages(), [failed, fail] = useState(false);
  const videos = item.remoteTrailers?.filter(row => {
    try { const url = new URL(row.url); return url.protocol === 'https:' && !url.username && !url.password; }
    catch { return false; }
  });
  if (!videos?.length) return null;
  return <View className="gap-2 items-start">
    {videos.map((row, i) => <Action key={i} label={row.title || t('library:externalTrailer')}
      press={() => { fail(false); void Linking.openURL(row.url).catch(() => fail(true)); }} />)}
    {failed && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:unavailableExternal')}</Text>}
  </View>;
}

function Related({ hub, item, open, enabled }: { hub: Hub; item: Item; open: Open; enabled: boolean }) {
  const t = useMessages(), [person, select] = useState<{ id: string; name: string }>();
  if (!item.slotId || item.spoilerHidden) return null;
  const shared = { hub, slot: item.slotId, id: item.id, open };
  const edition = 'versions' in item ? editionFor(item) : undefined;
  return <View className="gap-5">
    {edition && (edition.partCount ?? 0) > 1 && <Extra {...shared} id={edition.id} kind="parts" title={t('library:parts')} />}
    {!!item.trailerCount && <Extra {...shared} kind="trailers" title={t('library:trailers')} />}
    {!item.trailerCount && <RemoteTrailers item={item} />}
    {!!item.featureCount && <Extra {...shared} kind="features" title={t('library:extras')} />}
    {enabled && <Extra {...shared} kind="themes" optional title={t('library:themes')} />}
    {!!item.people?.length && <View className="gap-2">
      <Text accessibilityRole="header" className="text-ink text-2xl font-semibold">{t('library:people')}</Text>
      <ScrollView horizontal contentContainerStyle={styles.row}>
        {item.people.map((row, i) => <Thumb key={i} url={row.imageUrl} person name={row.name} subtitle={row.role} open={() => select(row)} />)}
      </ScrollView>
    </View>}
    {person && <Panel close={() => select(undefined)} title={person.name}>
      <Extra {...shared} kind="filmography" id={person.id} title={t('library:filmography')} open={card => { select(undefined); open(card); }} />
    </Panel>}
    {enabled && <Extra {...shared} kind="similar" optional title={t('library:similar')} />}
  </View>;
}

function Sources({ item, props }: { item: Item; props: Common }) {
  const t = useMessages(), { alternatives, busy, name } = props;
  if (!alternatives || alternatives.length < 2) return name ? <Text className="text-secondary text-lg">{name}</Text> : null;
  const menu = playbackSourceChoices(alternatives, item, props.formatLocale);
  return <TVChoices label={t('library:playableSource')} selected={menu.selected ? [menu.selected] : []} disabled={busy}
    choices={menu.choices.map(option => ({ ...option, label: props.sourceName(option.source, 'badge') + ' · ' + option.label }))} choose={id => {
      const target = menu.target(id);
      if (target) props.switchSource(target);
    }} />;
}

function Controls({ props, inline }: { props: Common & MovieProps; inline: boolean }) {
  const { movie, busy, formatLocale } = props, t = useMessages();
  const version = editionFor(movie), info = [version?.container?.toUpperCase(), version?.videoCodec?.toUpperCase(),
    version?.width && version.height && formatMeasurement(version.width, formatLocale) + ' × ' + formatMeasurement(version.height, formatLocale), diagnosticValue('color', version?.dynamicRange),
    version?.bitrate && formatMeasurement(version.bitrate / 1000000, formatLocale, 1) + ' Mbps'].filter(Boolean).join(' · ');
  const [manual, choose] = useState<Preselection>({}), [technical, explain] = useState(false);
  const values = { ...preferredTracks(version?.tracks, props.trackPreferences, manual.audio), ...manual };
  const play = (position: number) => props.play(position, values);
  const primary = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  const entered = useRef(false);
  useEffect(() => {
    if (busy || movie.missing || entered.current) return;
    const frame = requestAnimationFrame(() => {
      if (!primary.current) return;
      entered.current = true;
      primary.current.requestTVFocus?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [busy, movie.missing]);
  const details = <View className="gap-2">
    {!!info && <Text className="text-ink text-xl">{info}</Text>}
    {version?.tracks?.map(track => <Text className="text-secondary text-lg" key={track.kind + track.index}>
      {t(track.kind === 'audio' ? 'library:techAudio' : 'library:techSubtitle') + ' · ' + displayTrack(track)}
    </Text>)}
  </View>;
  return <View className="gap-5">
    <View className="flex-row items-center flex-wrap gap-4">
      {!movie.missing && <>
        <Action ref={primary} primary icon="play" preferred disabled={busy} label={movie.position ? t('library:resume') + ' · ' + formatPlaybackTime(movie.position) : t('common:play')}
          press={() => play(resumeAt(movie, props.context))} />
        {movie.position > 0 && <Action label={t('library:startOver')} disabled={busy} press={() => play(0)} />}
        {props.next && <Action icon="next" label={t('library:nextEpisode')} press={props.next} disabled={busy} />}
        {props.watchTogether && <Action icon="people" label={props.groupMember ? t('library:groupAdd', { name: props.movie.title })
          : t('library:syncPlay')} disabled={busy || props.groupBusy} press={props.watchTogether} />}
        {props.add && <Action label={t('catalog:addToPlaylist')} icon="plus" disabled={busy} press={props.add} />}
        {movie.favorite !== undefined && <Action icon="heart" label={t('library:favorite')} checked={movie.favorite} disabled={busy} press={props.favorite} />}
        <Action icon="check" label={t(movie.played ? 'home:markUnplayed' : 'home:markPlayed')} disabled={busy} press={props.played} />
      </>}
      {movie.spoilerHidden && <Action label={t('library:showSpoiler')} disabled={busy} press={props.showSpoiler} />}
      {movie.missing && <Text className="text-secondary text-xl">{t('library:missing')}</Text>}
    </View>
    <View className="flex-row items-center flex-wrap gap-4">
      <Sources item={movie} props={props} />
      {movie.versions.length > 1 ? <TVChoices label={t('library:version')} selected={[movie.versionId]} disabled={busy}
        choices={movie.versions.map(row => ({ value: row.id, label: row.positionKnown === false
          ? t('library:versionUnknown', { name: row.name }) : row.position > 0
            ? t('library:versionResume', { name: row.name, position: formatPlaybackTime(row.position) }) : row.name }))}
        choose={id => { if (id !== movie.versionId) props.changeVersion(id); }} />
        : version && version.name !== movie.title && <Text className="text-ink text-lg">{version.name}</Text>}
      {!movie.missing && (['audio', 'subtitle'] as const).map(kind => {
        const tracks = version?.tracks?.filter(row => row.kind === kind);
        if (!tracks?.length) return null;
        if (kind === 'audio' && tracks.length === 1) return <Text className="text-ink text-lg" key={kind}>{displayTrack(tracks[0]!)}</Text>;
        return <TVChoices key={kind} label={t(kind === 'audio' ? 'player:audioTrack' : 'player:subtitles')}
          disabled={busy} selected={[String(values[kind] ?? -2)]}
          choices={[{ value: '-2', label: t('common:automatic') }, ...(kind === 'subtitle' ? [{ value: '-1', label: t('common:off') }] : []),
            ...tracks.map(row => ({ value: String(row.index), label: displayTrack(row) }))]}
          choose={id => choose({ ...manual, [kind]: id === '-2' ? undefined : Number(id) })} />;
      })}
      {!movie.missing && !version?.tracks?.length && <Text className="text-secondary text-lg">{t('library:trackAtPlayback')}</Text>}
      {!movie.missing && movie.positionKnown === false && <Text className="text-secondary text-lg">{t('library:progressUnknown')}</Text>}
    </View>
    {movie.position > 0 && movie.duration > movie.position && <Text className="text-secondary text-xl">
      {t('library:remaining', { time: formatPlaybackTime(movie.duration - movie.position) })}</Text>}
    <Synopsis text={movie.overview} />
    {!movie.spoilerHidden && !movie.missing && !!movie.chapters.length && <View className="gap-2">
      <Text accessibilityRole="header" className="text-ink text-2xl font-semibold">{t('library:showChapters')}</Text>
      <ScrollView horizontal contentContainerStyle={styles.row}>
        {movie.chapters.map((chapter, i) => <Action key={i} label={[chapter.title, formatPlaybackTime(chapter.start)].filter(Boolean).join(' · ')}
          disabled={busy} press={() => play(chapter.start)} />)}
      </ScrollView>
    </View>}
    {(!!info || !!version?.tracks?.length) && (inline ? details : <View className="items-start">
      <Action label={t('library:mediaInfo')} press={() => explain(true)} />
      {technical && <Panel title={t('library:mediaInfo')} close={() => explain(false)}>{details}</Panel>}
    </View>)}
  </View>;
}

function Episode({ entry, props, preferred, spoilerBlur }: { entry: LibraryEpisode; props?: Common & ShowProps; preferred: boolean; spoilerBlur: boolean }) {
  const t = useMessages(), [visible, show] = useState<LibraryMovie>(), [failed, fail] = useState(false), [pending, load] = useState(false);
  const [revealed, setRevealed] = useState(false), [expanded, expand] = useState(false);
  const name = [entry.seasonNumber === 0 && t('library:special'), code(t, entry), entry.title].filter(Boolean).join(' · ');
  const item = visible ?? entry, url = item.thumbUrl ?? item.posterUrl;
  const shouldMaskOverview = spoilerBlur && !entry.played && entry.position === 0 && !entry.spoilerHidden && !!item.overview && !revealed;
  const subtitle = [entry.played && t('library:watched'), entry.missing && t('library:missing'),
    entry.duration > 0 && formatPlaybackTime(entry.duration)].filter(Boolean).join(' · ');
  return <View className="flex-row items-center gap-5 p-3">
    <Pressable disabled={props?.busy || entry.missing} focusable={!entry.missing} accessibilityRole="button"
      accessibilityLabel={name} onPress={() => {
        if (props) props.episode(entry.id);
        else { setRevealed(true); expand(!expanded); }
      }} hasTVPreferredFocus={preferred}
      style={({ focused }) => [{ flex: 1, flexDirection: 'row', gap: 20, alignItems: 'center', padding: 10, borderRadius: 14, backgroundColor: '#1a1a1c', borderWidth: 1, borderColor: '#262628' }, focused && styles.focused]}>
      <View style={[styles.frame, { width: '24%', aspectRatio: 16 / 9 }]}>
        {url ? <Image source={{ uri: url }} style={StyleSheet.absoluteFill} /> : <Icon name="film" color="#a1a1a6" />}
        {entry.duration > 0 && entry.position > 0 && <View style={{ position: 'absolute', bottom: 0, start: 0,
          width: `${Math.min(100, 100 * entry.position / entry.duration)}%`, height: 2, backgroundColor: '#fff' }} />}
      </View>
      <View className="flex-1 gap-2">
        <Text className="text-ink text-xl font-semibold">{name}</Text>
        {!!subtitle && <Text className="text-secondary text-lg">{subtitle}</Text>}
        {!!item.overview && <Text className="text-secondary text-lg" style={shouldMaskOverview ? { opacity: 0.14 } : undefined} numberOfLines={expanded ? undefined : 3}>{item.overview}</Text>}
      </View>
    </Pressable>
    {shouldMaskOverview && <Action label={t('home:clickToReveal')} disabled={props?.busy} press={() => setRevealed(true)} />}
    {props && entry.spoilerHidden && <Action label={t(visible ? 'library:hideSpoiler' : 'library:showSpoiler')}
      disabled={props.busy || pending} press={() => {
        if (visible) { show(undefined); return; }
        load(true); fail(false);
        void props.hub.details(entry.id, undefined, props.show.detail.slotId, true).then(show, () => fail(true)).finally(() => load(false));
      }} />}
    {failed && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:requestError')}</Text>}
  </View>;
}

function DetailBackdrop({ art }: { art?: string }) {
  if (!art) return null;
  return <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Image source={{ uri: art }} style={{ width: '100%', height: '85%', opacity: 0.7 }} />
      <Svg width="100%" height="100%" style={StyleSheet.absoluteFill}>
        <Defs>
          <LinearGradient id="side" x1="0%" y1="0%" x2="100%" y2="0%">
            <Stop offset="0" stopColor="#0a0a0a" stopOpacity={0.92} /><Stop offset="1" stopColor="#0a0a0a" stopOpacity={0.1} />
          </LinearGradient>
          <LinearGradient id="bottom" x1="0%" y1="0%" x2="0%" y2="100%">
            <Stop offset="0" stopColor="#0a0a0a" stopOpacity={0} /><Stop offset="0.84" stopColor="#0a0a0a" />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#side)" /><Rect width="100%" height="100%" fill="url(#bottom)" />
      </Svg>
    </View>;
}

export function TVDiscoveryDetail({ hub, entry, insets, close, formatLocale }: Pick<Common, 'hub' | 'insets' | 'close' | 'formatLocale'> & {
  entry: MergedCatalogEntry;
}) {
  const t = useMessages(), prefs = useVideoPreferences(hub, true), height = useWindowDimensions().height;
  const [person, select] = useState<NonNullable<SourceCatalogDetail['people']>[number]>();
  const item = discoveryVideo(entry), art = item.backdropUrl ?? item.thumbUrl;
  const { season, choices, episodes, error, retry, select: change } = useDiscoverySeasons(entry, hub.discoveryEpisodes);
  const header = <View className="gap-5" style={{ padding: 10, paddingTop: art ? Math.min(148, height * 0.15) : 10 }}>
    <Summary item={item} poster={prefs.poster.value === 'true' || !art} end={false} formatLocale={formatLocale} />
    <Synopsis text={item.overview} />
    {season && choices.length > 1 && <TVChoices label={t('library:season')} selected={[season]} choices={choices} disabled={false} choose={change} />}
    {season && (error ? <View className="flex-row items-center gap-4">
      <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:requestError')}</Text>
      <Action label={t('common:retry')} press={retry} />
    </View> : !episodes || !episodes.length ? <Text className="text-secondary text-lg">
      {t(episodes ? 'library:noEpisodes' : 'library:loading')}</Text> : null)}
  </View>;
  const footer = <View style={{ padding: 10, gap: 20 }}>
    <RemoteTrailers item={item} />
    {!!item.people?.length && <View className="gap-2">
      <Text accessibilityRole="header" className="text-ink text-2xl font-semibold">{t('library:people')}</Text>
      <ScrollView horizontal contentContainerStyle={styles.row}>
        {item.people.map(row => <Thumb key={row.id} url={row.imageUrl} person name={row.name} subtitle={row.role} open={() => select(row)} />)}
      </ScrollView>
    </View>}
    {person && <Panel close={() => select(undefined)} title={person.name}>
      <View className="items-center gap-4">
        {person.imageUrl && <Image source={{ uri: person.imageUrl }} resizeMode="contain" style={{ height: Math.min(380, height / 2), width: 260 }} />}
        {!!person.role && <Text className="text-ink text-xl">{person.role}</Text>}
      </View>
    </Panel>}
  </View>;
  return <View className="flex-1 bg-canvas" style={insets}>
    <DetailBackdrop art={art} />
    <View className="flex-row gap-5 items-center justify-between p-2">
      <Text className="text-secondary text-xl">{[entry.cardServerName, t('library:metadataOnlyBadge')].join(' · ')}</Text>
      <Action label={t('library:musicBack')} preferred press={close} />
    </View>
    {season ? <FlashList data={episodes ?? []} keyExtractor={row => row.id} ListHeaderComponent={header} ListFooterComponent={footer}
      renderItem={({ item: row }) => <Episode key={row.id} entry={row} preferred={false} spoilerBlur={prefs.spoilerBlur.value === 'true'} />} />
      : <ScrollView>{header}{footer}</ScrollView>}
  </View>;
}

export function TVVideoDetail(props: Common & (MovieProps | ShowProps)) {
  const { hub, busy, context, insets } = props, t = useMessages();
  const item = 'movie' in props ? props.movie : props.show.detail;
  const prefs = useVideoPreferences(hub, true), art = item.backdropUrl ?? item.thumbUrl;
  const height = useWindowDimensions().height;
  const preferred = 'show' in props ? props.show.episodes.find(row => !row.missing && row.id === props.selected)
    ?? props.show.episodes.find(row => !row.missing) : undefined;
  const header = <View className="gap-5" style={{ padding: 10, paddingTop: art ? Math.min(148, height * 0.15) : 10 }}>
    <Summary item={item} context={context} poster={prefs.poster.value === 'true'} end={prefs.showFinish.value === 'true'}
      formatLocale={props.formatLocale} hourCycle={props.hourCycle} />
    {'movie' in props ? <Controls props={props} inline={prefs.showMedia.value === 'true'} />
      : <>
        <Synopsis text={item.overview} />
        <View className="flex-row items-center gap-5">
          <Sources item={item} props={props} />
          {props.show.detail.display !== 'episodes' && props.show.detail.seasons.length > 1 && <TVChoices
            label={t('library:season')} selected={[props.show.seasonId ?? '']} disabled={busy}
            choices={props.show.detail.seasons.map(row => ({ label: row.name, value: row.id }))} choose={props.season} />}
        </View>
        {!props.show.episodes.length && <Text className="text-secondary text-lg">{t('library:noEpisodes')}</Text>}
      </>}
  </View>;
  const footer = <View style={{ padding: 10, gap: 20 }}>
    <Related hub={hub} item={item} enabled={!!context} open={props.related} />
    {'movie' in props && props.history && <History movie={props.movie} hub={hub} />}
  </View>;
  return <View className="flex-1 bg-canvas" style={insets}>
    <DetailBackdrop art={art} />
    <View className="flex-row gap-5 items-center justify-between p-2">
      <View className="flex-1">
        {!!props.error && <Text accessibilityRole="alert" className="text-red-200 text-xl">{props.error}</Text>}
        {busy && <Text accessibilityLiveRegion="polite" className="text-secondary text-xl">{t('library:loading')}</Text>}
      </View>
      <Action label={t('common:close')} preferred={'movie' in props ? props.movie.missing : !preferred} press={props.close} />
    </View>
    {'movie' in props ? <ScrollView>{header}{footer}</ScrollView> :
      <FlashList data={props.show.episodes} keyExtractor={row => row.id} ListHeaderComponent={header} ListFooterComponent={footer}
        initialScrollIndex={props.selected && preferred?.id === props.selected ? props.show.episodes.indexOf(preferred) : undefined}
        renderItem={({ item: entry }) => <Episode key={entry.id} props={props} entry={entry} preferred={preferred?.id === entry.id} spoilerBlur={prefs.spoilerBlur.value === 'true'} />} />}
  </View>;
}
