import { useMessages } from '@mediamanager/i18n/react';
import { sourceBadge, type SourceName } from '@mediamanager/app-state/accounts';
import { discoveryOrders, usePreference } from '@mediamanager/app-state/preferences';
import type { SourceDiscoveryOrder } from '@mediamanager/plugin-sdk';
import { discoveryVideo, discoveryWork, useDiscoverySeasons } from '@mediamanager/app-state/video';
import { useCallback, useEffect, useState, type ReactNode, type RefObject } from 'react';
import type { MergedBrowseResult, MergedCatalogEntry, openLibrarySource } from './library-source';
import { CatalogRail, CatalogTabs } from './catalog-rail';
import { BrowseCard } from './catalog-card';
import { HomeHeading, SkeletonRow } from './library-home';
import { Icon } from './icon';
import { BrowseSearch } from './library-search';
import { Episode, Related, SeasonHeading, Seasons, SeriesSeasonSplitNav, Summary } from './video-detail';

type Source = ReturnType<typeof openLibrarySource>;
type Domain = MergedCatalogEntry['domain'];
type Actions = { busy: boolean; open(entry: MergedCatalogEntry, button: HTMLButtonElement, signal?: AbortSignal): void };

export function DiscoveryCard({ entry, busy, open, sources, showBadge }: Actions & {
  entry: MergedCatalogEntry; sources?: SourceName; showBadge?: boolean;
}) {
  const badge = sources && showBadge && entry.playableSources.length ? sourceBadge(entry.playableSources, sources) : undefined;
  return <BrowseCard title={entry.title} lang={entry.titleLanguage} subtitle={entry.year} poster={entry.posterUrl}
    fallback={entry.domain === 'movie' ? 'film' : 'tv'} badge={badge} busy={busy} open={button => open(entry, button)} />;
}

type Browse = Actions & { source: Source; slotId?: string; revision: number; browse(domain: Domain, query: string): void; order: SourceDiscoveryOrder };

export function DiscoveryOrder({ order, select, busy, series }: { order: SourceDiscoveryOrder; select(value: SourceDiscoveryOrder): void; busy: boolean; series: boolean }) {
  const t = useMessages();
  return <CatalogTabs className="discovery-order" selected={order} label={t('catalog:sort')}>
    {discoveryOrders.map(value => <button key={value} disabled={busy} aria-pressed={value === order}
      onClick={() => { if (value !== order) select(value); }}>{t(series && value === 'release' ? 'catalog:rank-series' : `catalog:rank-${value}` as const)}</button>)}
  </CatalogTabs>;
}

function DiscoveryRow({ domain, query, source, slotId, revision, browse, order, children, onReady, ...actions }: Browse & {
  domain: Domain | 'trending'; query: string; children?: ReactNode; onReady?(hasResults: boolean): void;
}) {
  const t = useMessages();
  const [row, setRow] = useState<{ order: SourceDiscoveryOrder; page: MergedBrowseResult }>();
  const results = row?.order === order ? row.page : undefined;
  const [failed, fail] = useState(false), [attempt, retry] = useState(0);
  const [pending, setPending] = useState(true);
  const hasResults = !!results?.entries.length;
  useEffect(() => { if (!pending) onReady?.(hasResults); }, [pending, hasResults, onReady]);
  useEffect(() => {
    let active = true;
    setPending(true);
    fail(false);
    void source.call('browseMerged', domain, query, { discoverySlotId: slotId, discoveryOrder: order }).then(page => {
      if (!active) return;
      // Keep the visible rail during a failed refresh, never across queries or rankings.
      setRow(previous => previous?.order === order && page.warnings.length && !page.entries.length
        ? { order, page: { ...previous.page, warnings: page.warnings } } : { order, page });
      setPending(false);
    }, () => { if (active) { fail(true); setPending(false); } });
    return () => { active = false; };
  }, [source, slotId, domain, query, order, revision, attempt]);
  const title = t(domain === 'trending' ? 'catalog:trending' : domain === 'movie' ? 'library:movies' : 'library:shows');
  const more = domain !== 'trending' && (!query || results?.nextOffset != null) ? () => browse(domain, query) : undefined;
  const loading = !results && !failed;
  return <section className={loading ? 'home-row home-skeleton' : 'home-row'} data-discovery={domain} data-row-key={domain} aria-busy={pending}>
    <HomeHeading title={title} busy={actions.busy} onOpen={more}>{children}</HomeHeading>
    {(failed || !!results?.warnings.length) && <div role="alert" className="catalog-notice">
      {results?.warnings.length ? t('library:sourceUnavailable', { names: results.warnings.join(', ') }) : t('library:requestError')}
      <button className="secondary" disabled={pending} onClick={() => retry(attempt + 1)}>{t('common:retry')}</button>
    </div>}
    {loading && <SkeletonRow view="poster-cards" />}
    {results && !results.entries.length && !results.warnings.length && <p>{t(domain === 'movie' ? 'library:empty' : 'library:noShows')}</p>}
    {!!results?.entries.length && <CatalogRail count={results.entries.length} shape="poster">
      {results.entries.map(entry => <DiscoveryCard key={entry.key} entry={entry} {...actions} />)}
    </CatalogRail>}
  </section>;
}

export function DiscoveryHome({ orders, ...props }: Omit<Browse, 'order'> & {
  orders: Record<Domain, SourceDiscoveryOrder>;
}) {
  const [draft, setDraft] = useState(''), [query, search] = useState('');
  const t = useMessages(), period = usePreference(props.source, 'trending_window', 'day');
  // Both rows load independently. A faster response from TV must not skip the first movie.
  const [movies, setMovies] = useState<boolean>(), [shows, setShows] = useState<boolean>();
  const waiting = !!query && (movies === undefined || !movies && shows === undefined);
  return <>
    <BrowseSearch draft={draft} change={setDraft} query={query} loading={waiting}
      search={text => { setMovies(undefined); setShows(undefined); search(text); }} />
    {!query && period.loaded && <DiscoveryRow {...props} domain="trending" order={period.value} query="">
      <CatalogTabs className="trend-window" selected={period.value} label={t('catalog:trending')}>
        {(['day', 'week'] as const).map(value => <button key={value} aria-pressed={period.value === value} disabled={props.busy}
          onClick={() => period.update(value)}>{t(`catalog:trend-${value}` as const)}</button>)}
      </CatalogTabs>
    </DiscoveryRow>}
    {period.failed && <p role="alert">{t('common:preferenceError')}</p>}
    {(['movie', 'series'] as const).map(domain =>
      <DiscoveryRow key={domain + query} {...props} domain={domain} query={query} order={orders[domain]}
        onReady={!query ? undefined : domain === 'movie' ? setMovies : setShows} />)}
  </>;
}

function DiscoveryEpisodes({ source, entry, seasonId, spoilerBlur }: { source: Source; entry: MergedCatalogEntry; seasonId: string; spoilerBlur: boolean }) {
  const t = useMessages();
  const { episodes, error, retry } = useDiscoverySeasons(entry, useCallback(
    (slot, series, id) => source.call('discoveryEpisodes', slot, series, id), [source]), seasonId);
  return <>
    {error ? <div role="alert" className="catalog-notice">{t('library:requestError')}
      <button className="secondary" onClick={retry}>{t('common:retry')}</button></div>
      : !episodes ? <p role="status">{t('library:loading')}</p>
        : !episodes.length ? <p>{t('library:noEpisodes')}</p>
          : <ul className="episode-list">{episodes.map(row => <Episode key={row.id} entry={row} busy={false}
            spoilerBlur={spoilerBlur} season={entry.discoveryDetail?.seasons?.find(item => item.id === seasonId)?.number} />)}</ul>}
  </>;
}

export function DiscoveryDetails({ entry, source, locale, heading, seasonId, select, spoilerBlur, back, label, busy, open }: Actions & {
  entry: MergedCatalogEntry; source: Source; locale: string; heading: RefObject<HTMLHeadingElement | null>;
  seasonId?: string; select(id?: string): void;
  spoilerBlur: boolean; back(): void; label: string;
}) {
  const item = discoveryVideo(entry);
  const season = item.seasons?.find(row => row.id === seasonId);
  const backLabel = season ? item.title : label;
  return <article className="library-detail">
    <div className="library-detail-actions">
      {season ? <SeriesSeasonSplitNav
        seriesTitle={item.title}
        seasons={item.seasons ?? []}
        currentSeasonId={season.id}
        busy={busy}
        onBack={() => select()}
        selectSeason={target => select(target.id)}
      /> : <button className="secondary detail-back" title={backLabel} disabled={busy} onClick={() => back()}>
        <Icon name="back" /><span>{backLabel}</span></button>}
    </div>
    {season ? <>
      <SeasonHeading series={item} season={season} heading={heading} />
      <DiscoveryEpisodes key={season.id} entry={entry} source={source} spoilerBlur={spoilerBlur} seasonId={season.id} />
    </> : <>
      <Summary item={item} source={source} locale={locale} heading={heading} />
      {entry.domain === 'series' && !!item.seasons?.length &&
        <Seasons title={item.title} seasons={item.seasons} poster={item.posterUrl} select={select} />}
      <Related source={source} item={item} enabled={false} open={(card, trigger, signal) => {
        const next = discoveryWork(entry, card);
        if (next) open(next, trigger, signal);
      }} />
    </>}
  </article>;
}
