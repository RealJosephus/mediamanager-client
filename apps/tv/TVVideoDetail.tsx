import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Text } from './LocalizedText';
import { Image, Linking, Pressable, type PressableInstance, ScrollView, StyleSheet, TVFocusGuideView, View, useWindowDimensions } from 'react-native';
import { Modal } from './LocalizedModal';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { FlashList } from '@shopify/flash-list';
import { formatMeasurement, formatNumber, formatPlaybackTime, i18n, preferredTracks, type TrackPreferences } from '@mediamanager/i18n';
import { deviceTrackPreferences, useMessages } from '@mediamanager/i18n/react';
import { syncItemAction } from '@mediamanager/app-state/sync-play-view';
import { chapterOption, resumeChapterIndex } from '@mediamanager/app-state/timeline';
import { discoveryVideo, useDiscoverySeasons, displayTrack, editionFor, episodeLabels, formatEpisodeTag, finishTime, mediaBadges, mediaFacts, mediaTrackGroups, playbackSourceChoices, resumeAt, useExtra, videoParts,
  missingEpisodeLabel, seasonHeading, trailerLinks, useCredits, useMissingEpisodes, useWatchHistory, videoActions, workTerms, type DiscoveryVideo, type EpisodeContext, type Preselection, type VideoActions, type VideoItem, type WorkSelection } from '@mediamanager/app-state/video';
import type { LibraryEpisode, LibraryMovie, LibrarySeries, MergedCatalogEntry, MergedSourceRef } from '@mediamanager/app-state/library';
import type { SourceCatalogDetail, SourceDisplaySettings, SourceMediaCard, SourceVideoExtra } from '@mediamanager/plugin-sdk';
import { Action, NavigationAction, PanelHeading, focusBounds } from './Action';
import { TVChoices } from './PluginFields';
import { TVPlaybackDevices } from './TVPlaybackDevices';
import { FormScroll } from './FormScroll';
import { trackMenuOptions } from '@mediamanager/app-state/choice-search';
import { Icon } from './Icon';
import { styles } from './TVCard';
import type { openLibrary } from './library';
import { downloadableEdition } from '@mediamanager/app-state/offline-editions';
import { TVDownloadAction, type DownloadPage } from './TVDownloads';

type Hub = Awaited<ReturnType<typeof openLibrary>>;
type Item = LibraryMovie | LibrarySeries;
export type TVWork = WorkSelection & { target?: string; origin?: { slotId: string; id: string } };
type Open = (card: SourceMediaCard, visit?: TVWork) => void;
export type VideoIssue = {
  stage: string; retry(): void; skip?(): void; transcode?(): void;
  problem?: ReturnType<typeof import('@mediamanager/app-state/video').playbackFailure>;
};
type Common = {
  hub: Hub; busy: boolean; context?: SourceDisplaySettings; error: string; close(): void;
  insets: { paddingHorizontal: number; paddingVertical: number }; name?: string; related: Open;
  work?: TVWork; selectWork(visit?: TVWork): void;
  alternatives?: MergedSourceRef[]; switchSource(source: MergedSourceRef): void;
  sourceFailure?: { names: string; retry(): void };
  sourceName: import('@mediamanager/app-state/accounts').SourceName;
  prefs: import('@mediamanager/app-state/home').LibraryHome['videoPrefs'];
  formatLocale?: string; hourCycle?: 'auto' | 'h23' | 'h12';
};
type MovieProps = VideoActions & {
  trackPreferences: TrackPreferences;
  playbackAllowed?: boolean;
  canCast?: boolean;
  downloads?(page: DownloadPage): void;
  movie: LibraryMovie; historyTarget?: string; watchTogether?(): void; groupMember?: boolean; groupBusy?: boolean;
  play(position: number, options: Preselection): void; changeVersion(id: string): void;
  showSpoiler(): void; next?(): void;
};
type ShowProps = {
  actions?: VideoActions;
  seasonAction?: { label: string; press(): void };
  show: EpisodeContext; season(id: string): void; episode(id: string): void; selected?: string;
};

function Panel({ title, children, close, restoring, nested, form }: {
  title: string; children: ReactNode; close(): void; restoring?: boolean; nested?: boolean; form?: boolean;
}) {
  return <Modal transparent onRequestClose={close}>
    <View className="flex-1 items-center justify-center bg-black/70">
      <TVFocusGuideView autoFocus trapFocusUp trapFocusDown trapFocusLeft trapFocusRight
        style={[styles.modal, { width: '76%', maxHeight: '85%' }, form && { height: '85%' }]}>
        <PanelHeading title={title} close={close} preferred={!restoring} nested={nested} />
        {form ? <FormScroll>{children}</FormScroll> :
          <ScrollView contentContainerStyle={{ padding: 10, gap: 16 }}>{children}</ScrollView>}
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

function Summary({ item, context, poster, end, formatLocale, hourCycle = 'auto', audioIndex }: {
  audioIndex?: number;
  item: Item | SourceCatalogDetail; context?: SourceDisplaySettings; poster: boolean; end: boolean; formatLocale?: string; hourCycle?: 'auto' | 'h23' | 'h12';
}) {
  const t = useMessages(), [broken, fail] = useState(false), [now, update] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => update(Date.now()), 30000); return () => clearInterval(timer); }, []);
  const movie = 'versions' in item ? item : undefined;
  const finish = movie && end ? finishTime(movie.duration, movie.position, formatLocale ?? i18n.resolvedLanguage ?? 'en-US', now, hourCycle) : undefined;
  const seasonCount = 'seasons' in item && item.seasons ? item.seasons.filter(row => row.number !== 0).length : 0;
  const parts = [item.year, seasonCount ? t('library:seasonCount', { count: seasonCount }) : '',
    'episodeCount' in item && item.episodeCount ? t('library:episodeCount', { count: item.episodeCount }) : '',
    item.contentRating, item.communityRating ? '★ ' + formatMeasurement(item.communityRating, formatLocale, 1) : '',
    'duration' in item && item.duration > 0 && formatPlaybackTime(item.duration), finish && t('library:endsAt', { time: finish })];
  const badges = movie ? mediaBadges(editionFor(movie), audioIndex) : [];
  return <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 28 }}>
    {poster && item.posterUrl && <Image source={{ uri: item.posterUrl }} style={{ height: 210, width: 140, borderRadius: 12 }} />}
    <View className="flex-1 gap-3">
      {movie?.type === 'episode' && <Text className="text-secondary text-xl">{[movie.seriesName, formatEpisodeTag(movie)].filter(Boolean).join(' · ')}</Text>}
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

function Synopsis({ text, expansion }: { text: string; expansion?: ReturnType<typeof useCredits>['biography'] }) {
  const t = useMessages(), [long, overflow] = useState(false), local = useState(false);
  const [expanded, expand] = expansion ?? local;
  if (!text) return null;
  return <View className="gap-3">
    <Text accessible={false} aria-hidden style={{ position: 'absolute', width: '100%', opacity: 0 }}
      onTextLayout={event => overflow(event.nativeEvent.lines.length > 3)} className="text-ink text-xl">{text}</Text>
    <Text className="text-ink text-xl" numberOfLines={expanded ? undefined : 3}>{text}</Text>
    {long && <View className="items-start"><Action label={t(expanded ? 'library:lessText' : 'library:moreText')}
      press={() => expand(!expanded)} /></View>}
  </View>;
}

function History({ hub, movie, target }: { hub: Hub; movie: LibraryMovie; target: string }) {
  const t = useMessages(), { page, loading, failed, expanded, toggle, load } = useWatchHistory(offset => hub.listWatchStates(movie, offset, target));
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

function Thumb({ url, name, subtitle, person, poster, preferred, disabled, open }: {
  url?: string; name: string; subtitle?: string; person?: boolean; poster?: boolean; preferred?: boolean; disabled?: boolean; open(): void;
}) {
  const [failed, fail] = useState(false);
  const width = person ? 156 : poster ? 176 : 258;
  return <Pressable onPress={open} hasTVPreferredFocus={preferred} disabled={disabled} accessibilityLabel={name} accessibilityRole="imagebutton"
    style={focusBounds}>
    {({ focused }) => <View style={[{ width, padding: 4, gap: 8 }, focused && styles.focused]}>
      <View style={[styles.frame, { width: width - 8, aspectRatio: person ? 1 : poster ? 2 / 3 : 16 / 9, borderRadius: person ? 90 : 12 }]}>
        {url && !failed ? <Image source={{ uri: url }} onError={() => fail(true)} style={StyleSheet.absoluteFill} />
          : <Icon name={person ? 'user' : 'film'} color="#a1a1a6" />}
      </View>
      <Text className="text-ink text-xl" numberOfLines={2}>{name}</Text>
      {!!subtitle && <Text className="text-secondary text-lg" numberOfLines={2}>{subtitle}</Text>}
    </View>}
  </Pressable>;
}

function Extra({ hub, id, slot, kind, title, open, optional, empty }: { hub: Hub; id: string; slot: string; kind: SourceVideoExtra;
  title: string; open: Open; optional?: boolean; empty?: ReactNode }) {
  const page = useExtra(hub, slot, id, kind);
  if (!page.entries.length && !page.failed && !page.busy) return empty ?? null;
  return <ExtraRow page={page} title={title} open={open} optional={optional} />;
}

function ExtraRow({ page, title, open, optional, poster, target }: {
  page: ReturnType<typeof useExtra>; title: string; open: Open; optional?: boolean; poster?: boolean; target?: string;
}) {
  const t = useMessages();
  if (!page.entries.length && (optional || !page.failed && !page.busy)) return null;
  const count = poster && page.total && !page.failed ? ' · ' + formatNumber(page.total) : '';
  return <View className="gap-2">
    <Text accessibilityRole="header" className="text-ink text-2xl font-semibold">{title + count}</Text>
    <ScrollView horizontal contentContainerStyle={styles.row}>
      {page.entries.map((entry, i) => <Thumb key={entry.id + ':' + i} poster={poster} disabled={entry.missing}
        preferred={target === entry.kind + ':' + entry.id} subtitle={poster && entry.year ? String(entry.year) : undefined}
        url={poster ? entry.posterUrl ?? entry.thumbUrl : entry.thumbUrl ?? entry.posterUrl} name={entry.title} open={() => open(entry)} />)}
      {page.failed && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:requestError')}</Text>}
      {page.busy && <Text className="text-secondary text-lg">{t('library:loading')}</Text>}
      {page.more && <Action rail label={t(page.failed ? 'common:retry' : 'home:more')} press={page.load} />}
    </ScrollView>
  </View>;
}

function MissingEpisodes({ hub, show, busy, locale }: { hub: Hub; show: EpisodeContext; busy: boolean; locale?: string }) {
  const t = useMessages(), season = show.detail.seasons.find(row => row.id === show.seasonId);
  const page = useMissingEpisodes(hub, show.detail, season);
  const title = t('library:missingEpisodes');
  const [selected, select] = useState<(typeof page.entries)[number]>();
  const first = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  function navigate(move: () => void) {
    first.current?.requestTVFocus?.();
    select(undefined);
    move();
  }
  return <>
    <Action label={title} disabled={busy} press={page.toggle} />
    {page.visible && <Panel nested title={show.detail.title + ' · ' + title} close={page.toggle}>
      <View className="flex-row flex-wrap gap-3">
        {page.canSelectSeason && <Action multiple checked={page.seasonOnly} label={t('library:thisSeasonOnly')} press={page.toggleSeason} />}
        {!page.specialsOnly && <Action multiple checked={page.specials} label={t('library:includeSpecials')} press={page.toggleSpecials} />}
        <Action multiple ref={first} checked={page.upcoming} label={t('library:includeUpcoming')} press={page.toggleUpcoming} />
      </View>
      {page.busy ? <Text accessibilityLiveRegion="polite" className="text-secondary text-xl">{t('library:loading')}</Text>
        : page.failed ? <View className="items-start gap-3">
          <Text accessibilityRole="alert" className="text-red-200 text-xl">{t('library:requestError')}</Text>
          <Action label={t('common:retry')} press={page.retry} />
        </View> : !page.entries.length ? <Text className="text-secondary text-xl">{t('library:noMissingEpisodes')}</Text> :
        page.entries.map((row, index) => {
          const label = missingEpisodeLabel(row, locale);
          return <View key={index} className="flex-row items-start gap-4">
            {!!row.thumbUrl && !row.spoilerHidden && <Image source={{ uri: row.thumbUrl }} style={{ width: 176, height: 99, borderRadius: 8 }} />}
            <View className="flex-1 gap-2">
              <Pressable focusable accessibilityLabel={label} onFocus={() => select(row)}
                onPress={() => select(row)} style={focusBounds}>
                {({ focused }) => <View style={[{ padding: 8, borderRadius: 8 }, focused && styles.focused]}>
                  <Text className="text-ink text-xl font-semibold">{label}</Text>
                </View>}
              </Pressable>
              {selected === row && !!row.overview && !row.spoilerHidden && <Synopsis text={row.overview} />}
            </View>
          </View>;
        })}
      {!page.busy && <View className="flex-row gap-3">
        {page.previous && <Action label={t('home:previous')} press={() => navigate(page.previous!)} />}
        {page.next && <Action label={t('home:next')} press={() => navigate(page.next!)} />}
      </View>}
    </Panel>}
  </>;
}

function RemoteTrailers({ item }: { item: Item | SourceCatalogDetail }) {
  const t = useMessages(), [failed, fail] = useState(false);
  const videos = trailerLinks(item.remoteTrailers, t('library:externalTrailer'));
  if (!videos.length) return null;
  return <View className="gap-2 items-start">
    <Text accessibilityRole="header" className="text-ink text-2xl font-semibold">{t('library:trailers')}</Text>
    {videos.map(row => <Action key={row.url} label={row.title}
      press={() => { fail(false); void Linking.openURL(row.url).catch(() => fail(true)); }} />)}
    {failed && <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:unavailableExternal')}</Text>}
  </View>;
}

export function WorkPanel({ hub, slotId, item, visit, open, close, busy, error }: {
  hub: Hub; slotId: string; item: VideoItem | { id: string }; visit: TVWork; open: Open; close(): void; busy: boolean; error: string;
}) {
  const t = useMessages();
  const { movies, series, name, loading, empty, profileOnly, biography, snapshot } = useCredits(hub, slotId, item.id, visit);
  function choose(entry: SourceMediaCard) {
    if (busy) return;
    if (item.id === entry.id && (!('discovery' in item) || item.discovery === entry.kind)) { close(); return; }
    open(entry, { ...snapshot, target: entry.kind + ':' + entry.id });
  }
  return <Panel nested title={name} close={close} restoring={!!visit.target}>
    {busy && <Text accessibilityLiveRegion="polite" className="text-secondary text-lg">{t('library:loading')}</Text>}
    {!!error && <Text accessibilityRole="alert" className="text-red-200 text-lg">{error}</Text>}
    {visit.person && <View className="flex-row gap-5 items-center">
      {visit.person.imageUrl && <Image source={{ uri: visit.person.imageUrl }} style={{ height: 156, width: 104, borderRadius: 12 }} />}
      <View className="flex-1 gap-2">
        {!!visit.person.role && <Text className="text-ink text-xl">{visit.person.role}</Text>}
        {!!movies.person?.overview && <Synopsis text={movies.person.overview} expansion={biography} />}
      </View>
    </View>}
    {profileOnly ? null : loading || empty ? <Text className="text-secondary text-lg" accessibilityLiveRegion="polite">
      {t(loading ? 'library:loading' : 'home:noResults')}</Text> : <>
      <ExtraRow title={t('library:movies')} page={movies} poster target={visit.target} open={choose} />
      <ExtraRow title={t('library:shows')} page={series} poster target={visit.target} open={choose} />
    </>}
  </Panel>;
}

function Terms({ item, select }: { item: VideoItem; select(visit: TVWork): void }) {
  const t = useMessages();
  return workTerms(item).map(({ label, terms }) => <View key={label} className="gap-2">
    <Text accessibilityRole="header" className="text-secondary text-lg">{t(label)}</Text>
    <ScrollView horizontal contentContainerStyle={styles.row}>
      {terms.map(({ term, available }) => available
        ? <Action rail key={term.name} label={term.name} press={() => select({ term })} />
        : <Text key={term.name} className="text-ink text-xl">{term.name}</Text>)}
    </ScrollView>
  </View>);
}

function Related({ hub, item, open, enabled, select }: {
  hub: Hub; item: VideoItem; open: Open; enabled: boolean; select(visit: TVWork): void;
}) {
  const t = useMessages();
  if (!item.slotId || item.spoilerHidden) return null;
  const shared = { hub, slot: item.slotId, id: item.id, open };
  const parts = videoParts(item);
  return <View className="gap-5">
    {parts && <Extra {...shared} id={parts.id} kind="parts" title={t('library:parts')} />}
    {item.trailerCount ? <Extra {...shared} kind="trailers" title={t('library:trailers')} empty={<RemoteTrailers item={item} />} />
      : <RemoteTrailers item={item} />}
    {!!item.featureCount && <Extra {...shared} kind="features" title={t('library:extras')} />}
    {enabled && <Extra {...shared} kind="themes" optional title={t('library:themes')} />}
    {!!item.people?.length && <View className="gap-2">
      <Text accessibilityRole="header" className="text-ink text-2xl font-semibold">{t('library:people')}</Text>
      <ScrollView horizontal contentContainerStyle={styles.row}>
        {item.people.map((row, i) => <Thumb key={i} url={row.imageUrl} person name={row.name} subtitle={row.role} open={() => select({ person: row })} />)}
      </ScrollView>
    </View>}
    {enabled && <Extra {...shared} kind="similar" optional title={t('library:similar')} />}
  </View>;
}

function Sources({ item, props }: { item: Item; props: Common }) {
  const t = useMessages(), { alternatives, busy, name } = props;
  if (!alternatives?.length || alternatives.length === 1 && alternatives[0]?.slotId === item.slotId)
    return name ? <Text className="text-secondary text-lg">{name}</Text> : null;
  const menu = playbackSourceChoices(alternatives, item, props.formatLocale);
  return <TVChoices label={t('library:playableSource')} selected={menu.selected ? [menu.selected] : []} disabled={busy}
    choices={menu.choices.map(option => ({ ...option, label: props.sourceName(option.source, 'badge') + ' · ' + option.label }))} choose={id => {
      const target = menu.target(id);
      if (target) props.switchSource(target);
    }} />;
}

function DetailActions({ item, actions, busy }: { item: Item; actions: VideoActions; busy: boolean }) {
  return videoActions(item, actions).map(action => <Action key={action.key} iconOnly icon={action.icon} pending={busy}
    label={action.label} multiple checked={action.pressed} primary={action.pressed} press={action.press} />);
}

function Controls({ props, inline, values, choose }: {
  props: Common & MovieProps; inline: boolean; values: Preselection; choose(patch: Preselection): void;
}) {
  const { movie, busy, formatLocale } = props, t = useMessages();
  const version = editionFor(movie), info = mediaFacts(version, formatLocale).join(' · ');
  const download = props.downloads && downloadableEdition(movie);
  const currentChapter = resumeChapterIndex(movie);
  const groups = mediaTrackGroups(version?.tracks, deviceTrackPreferences());
  const [technical, explain] = useState(false);
  const play = (position: number) => props.play(position, values);
  const [casting, cast] = useState(false);
  const mayPlay = !movie.missing && props.playbackAllowed !== false;
  useEffect(() => { if (!mayPlay || !props.canCast) cast(false); }, [mayPlay, props.canCast]);
  const castButton = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  const primary = useRef<PressableInstance & { requestTVFocus?(): void }>(null);
  const entered = useRef(false);
  useEffect(() => {
    if (busy || movie.missing || props.work || entered.current) return;
    const frame = requestAnimationFrame(() => {
      if (!primary.current) return;
      entered.current = true;
      primary.current.requestTVFocus?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [busy, movie.missing, props.work]);
  const details = <View className="gap-2">
    {!!info && <Text className="text-ink text-xl">{info}</Text>}
    {groups.map(({ kind, title, rows, shared }) => <View key={kind} className="gap-2">
      <Text accessibilityRole="header" className="text-ink text-xl font-semibold">
        {[title + ' ' + formatNumber(rows.length, formatLocale), shared].filter(Boolean).join(' · ')}
      </Text>
      {rows.map(row => <Text className="text-secondary text-lg" key={row.value}>
        {[row.label, row.note].filter(Boolean).join(' · ')}
      </Text>)}
    </View>)}
  </View>;
  return <View className="gap-5">
    <View className="flex-row items-center flex-wrap gap-4">
      {mayPlay && <>
        <Action ref={primary} primary icon="play" preferred={!props.work} disabled={busy} label={movie.position ? t('library:resume') + ' · ' + formatPlaybackTime(movie.position) : t('common:play')}
          press={() => play(resumeAt(movie, props.context))} />
        {movie.position > 0 && <Action iconOnly icon="restart" label={t('library:startOver')} disabled={busy} press={() => play(0)} />}
        {download && props.downloads && <TVDownloadAction store={props.hub.downloads} selection={download}
          open={props.downloads} busy={busy} />}
        {props.next && <Action iconOnly icon="next" label={t('library:nextEpisode')} press={props.next} disabled={busy} />}
        {props.watchTogether && <Action iconOnly icon="people" label={props.groupMember ? syncItemAction(props.movie).label
          : t('library:syncPlay')} disabled={busy || props.groupBusy} press={props.watchTogether} />}
        {props.canCast && <Action ref={castButton} iconOnly icon="tv" label={t('library:cast')} disabled={busy} press={() => cast(true)} />}
        {props.canCast && casting && <Panel form title={t('library:cast')} close={() => {
          cast(false);
          requestAnimationFrame(() => castButton.current?.requestTVFocus?.());
        }}>
          <TVPlaybackDevices hub={props.hub} movie={movie} tracks={values} server={props.name}
            resume={resumeAt(movie, props.context)} />
        </Panel>}
      </>}
      {!movie.missing && !mayPlay && <Text className="text-secondary text-xl">{t('library:forbidden')}</Text>}
      {!movie.missing && <DetailActions item={movie} actions={props} busy={busy} />}
      {movie.spoilerHidden && <Action label={t('library:showSpoiler')} disabled={busy} press={props.showSpoiler} />}
      {movie.missing && <Text className="text-secondary text-xl">{t('library:missing')}</Text>}
    </View>
    <View className="flex-row items-center flex-wrap gap-4">
      <Sources item={movie} props={props} />
      {mayPlay && movie.versions.length > 1 ? <TVChoices label={t('library:version')} selected={[movie.versionId]} disabled={busy}
        choices={movie.versions.map(row => ({ value: row.id, label: row.positionKnown === false
          ? t('library:versionUnknown', { name: row.name }) : row.position > 0
            ? t('library:versionResume', { name: row.name, position: formatPlaybackTime(row.position) }) : row.name }))}
        choose={id => { if (id !== movie.versionId) props.changeVersion(id); }} />
        : version && version.name !== movie.title && <Text className="text-ink text-lg">{version.name}</Text>}
      {mayPlay && groups.map(({ kind, rows, choices }) => {
        if (kind === 'audio' && rows.length === 1) return <Text className="text-ink text-lg" key={kind}>
          {displayTrack(rows[0]!)}
        </Text>;
        const menu = trackMenuOptions(choices, rows);
        const search = menu.searchKeywords && { panelHint: menu.panelHint,
          keywords: new Map(choices.map(row => [String(row.value), menu.searchKeywords!(row)])) };
        return <TVChoices key={kind + '/' + version?.id} label={t(kind === 'audio' ? 'player:audioTrack' : 'player:subtitles')}
          disabled={busy} selected={[String(values[kind] ?? -2)]}
          search={search} choices={menu.choices.map(row => ({ value: String(row.value), label: displayTrack(row) }))}
          choose={id => choose({ [kind]: id === '-2' ? undefined : Number(id) })} />;
      })}
      {!movie.missing && movie.positionKnown === false && <Text className="text-secondary text-lg">{t('library:progressUnknown')}</Text>}
    </View>
    {movie.position > 0 && movie.duration > movie.position && <Text className="text-secondary text-xl">
      {t('library:remaining', { time: formatPlaybackTime(movie.duration - movie.position) })}</Text>}
    <Synopsis text={movie.overview} />
    {mayPlay && !movie.spoilerHidden && !!movie.chapters.length && <View className="gap-2">
      <Text accessibilityRole="header" className="text-ink text-2xl font-semibold">{t('library:showChapters')}</Text>
      <ScrollView horizontal contentContainerStyle={styles.row}>
        {movie.chapters.map((chapter, i) => <Action rail tabularNums key={i} label={chapterOption(chapter, i, t)}
          icon={currentChapter === i ? 'play' : undefined} disabled={busy} press={() => play(chapter.start)} />)}
      </ScrollView>
    </View>}
    {(!!info || !!groups.length) && (inline ? details : <View className="items-start">
      <Action label={t('library:mediaInfo')} press={() => explain(true)} />
      {technical && <Panel title={t('library:mediaInfo')} close={() => explain(false)}>{details}</Panel>}
    </View>)}
  </View>;
}

function Episode({ entry, props, preferred, spoilerBlur }: { entry: LibraryEpisode; props?: Common & ShowProps; preferred: boolean; spoilerBlur: boolean }) {
  const t = useMessages(), [visible, show] = useState<LibraryMovie>(), [failed, fail] = useState(false), [pending, load] = useState(false);
  const [revealed, setRevealed] = useState(false), [expanded, expand] = useState(false);
  const item = visible ?? entry, url = item.thumbUrl ?? item.posterUrl;
  const [broken, setBroken] = useState<string>();
  const { tag, title } = episodeLabels(item);
  const name = [entry.seasonNumber === 0 && t('library:special'), tag, title].filter(Boolean).join(' ') || t('home:details');
  const still = url && broken !== url;
  const placeholder = !still && tag && title;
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
        {still ? <Image source={{ uri: url }} onError={() => setBroken(url)} style={StyleSheet.absoluteFill} />
          : placeholder ? <Text className="text-ink text-xl font-semibold">{tag}</Text> : <Icon name="film" color="#a1a1a6" />}
        {entry.duration > 0 && entry.position > 0 && <View style={{ position: 'absolute', bottom: 0, start: 0,
          width: `${Math.min(100, 100 * entry.position / entry.duration)}%`, height: 2, backgroundColor: '#fff' }} />}
      </View>
      <View className="flex-1 gap-2">
        <Text className="text-ink text-xl font-semibold">{placeholder ? title : name}</Text>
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

export function TVDiscoveryDetail({ entry, ...props }: Common & { entry: MergedCatalogEntry }) {
  const seasons = useDiscoverySeasons(entry, props.hub.discoveryEpisodes);
  return <TVVideoDetail {...props} discovery={discoveryVideo(entry)} seasons={seasons} />;
}

type DiscoveryProps = { discovery: DiscoveryVideo; seasons: ReturnType<typeof useDiscoverySeasons> };

function DiscoverySeasons({ seasons, busy }: { seasons: DiscoveryProps['seasons']; busy: boolean }) {
  const t = useMessages(), { season, choices, episodes, error, retry, select } = seasons;
  if (!season) return null;
  return <>
    {choices.length > 1 && <TVChoices label={t('library:season')} selected={[season]} choices={choices} disabled={busy} choose={select} />}
    {error ? <View className="flex-row items-center gap-4">
      <Text accessibilityRole="alert" className="text-red-200 text-lg">{t('library:requestError')}</Text>
      <Action label={t('common:retry')} press={retry} />
    </View> : !episodes?.length ? <Text className="text-secondary text-lg">
      {t(episodes ? 'library:noEpisodes' : 'library:loading')}</Text> : null}
  </>;
}

export function TVVideoDetail(props: Common & (MovieProps | ShowProps | DiscoveryProps)) {
  const { hub, busy, context, insets, work, selectWork } = props, t = useMessages();
  const item = 'movie' in props ? props.movie : 'show' in props ? props.show.detail : props.discovery;
  const { prefs } = props, art = item.backdropUrl ?? item.thumbUrl;
  const height = useWindowDimensions().height;
  const show = 'show' in props ? props : undefined;
  const [manual, choose] = useState<Preselection>({});
  const tracks: Preselection = 'movie' in props
    ? { ...preferredTracks(editionFor(props.movie)?.tracks, props.trackPreferences, manual.audio), ...manual } : {};
  const episodes = show?.show.episodes ?? ('seasons' in props && props.seasons.season ? props.seasons.episodes ?? [] : undefined);
  const preferred = show?.show.episodes.find(row => !row.missing && row.id === show.selected)
    ?? show?.show.episodes.find(row => !row.missing);
  const header = <View className="gap-5" style={{ padding: 10, paddingTop: art ? Math.min(148, height * 0.15) : 10 }}>
    {props.sourceFailure && <View className="flex-row items-center gap-4">
      <Text accessibilityRole="alert" className="flex-1 text-secondary text-lg">
        {t('library:sourceUnavailable', { names: props.sourceFailure.names })}
      </Text>
      <Action label={t('common:retry')} disabled={busy} press={props.sourceFailure.retry} />
    </View>}
    <Summary item={item} context={context} poster={prefs.poster.value === 'true' || !art} end={prefs.showFinish.value === 'true'}
      formatLocale={props.formatLocale} hourCycle={props.hourCycle} audioIndex={tracks.audio} />
    {'movie' in props ? <Controls props={props} inline={prefs.showMedia.value === 'true'} values={tracks}
      choose={patch => choose(current => ({ ...current, ...patch }))} /> : <Synopsis text={item.overview} />}
    <Terms item={item} select={selectWork} />
    {'seasons' in props && <DiscoverySeasons seasons={props.seasons} busy={busy} />}
    {show && <>
      <View className="flex-row flex-wrap items-center gap-4">
        {show.actions && <DetailActions item={show.show.detail} actions={show.actions} busy={busy} />}
        <Sources item={show.show.detail} props={show} />
        {show.show.detail.display !== 'episodes' && show.show.detail.seasons.length > 1 && <TVChoices
          label={t('library:season')} selected={[show.show.seasonId ?? '']} disabled={busy}
          choices={show.show.detail.seasons.map(row => ({ label: seasonHeading(row, show.show.detail.title).text, value: row.id }))} choose={show.season} />}
        {show.seasonAction && <Action label={show.seasonAction.label} disabled={busy} press={show.seasonAction.press} />}
        {show.show.detail.missingEpisodeScope && <MissingEpisodes hub={hub} show={show.show} busy={busy} locale={props.formatLocale}
          key={JSON.stringify([show.show.detail.slotId, show.show.detail.id, show.show.seasonId])} />}
      </View>
      {!show.show.episodes.length && <Text className="text-secondary text-lg">{t('library:noEpisodes')}</Text>}
    </>}
  </View>;
  const footer = <View style={{ padding: 10, gap: 20 }}>
    <Related hub={hub} item={item} enabled={!!context} open={props.related} select={selectWork} />
    {'movie' in props && props.historyTarget && <History key={props.historyTarget} movie={props.movie} hub={hub} target={props.historyTarget} />}
  </View>;
  return <View className="flex-1 bg-canvas" style={insets}>
    <DetailBackdrop art={art} />
    <View className="flex-row gap-5 items-center justify-between p-2">
      <NavigationAction preferred={!work && ('movie' in props ? props.movie.missing : !preferred)} press={props.close} />
      <View className="flex-1">
        {!!props.error && <Text accessibilityRole="alert" className="text-red-200 text-xl">{props.error}</Text>}
        {busy && <Text accessibilityLiveRegion="polite" className="text-secondary text-xl">{t('library:loading')}</Text>}
      </View>
    </View>
    {episodes ? <FlashList data={episodes} keyExtractor={row => row.id} ListHeaderComponent={header} ListFooterComponent={footer}
      initialScrollIndex={show?.selected && preferred?.id === show.selected ? episodes.indexOf(preferred) : undefined}
      renderItem={({ item: entry }) => <Episode key={entry.id} props={show} entry={entry} preferred={!work && preferred?.id === entry.id}
        spoilerBlur={prefs.spoilerBlur.value === 'true'} />} /> : <ScrollView>{header}{footer}</ScrollView>}
    {work && item.slotId && <WorkPanel hub={hub} slotId={item.slotId} item={item} visit={work} busy={busy} error={props.error}
      open={props.related} close={props.close} />}
  </View>;
}
