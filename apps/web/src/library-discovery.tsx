import { useMessages } from '@mediamanager/i18n/react';
import { sourceBadge, type SourceName } from '@mediamanager/app-state/accounts';
import { discoveryOrders, usePreference } from '@mediamanager/app-state/preferences';
import type { SourceDiscoveryOrder } from '@mediamanager/plugin-sdk';
import { discoveryVideo, discoveryWork, useDiscoverySeasons } from '@mediamanager/app-state/video';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { MergedBrowseResult, MergedCatalogEntry, openLibrarySource } from './library-source';
import { CatalogRail, CatalogTabs, HomeHeading } from './catalog-rail';
import { BrowseCard } from './catalog-card';
import { RetryNotice } from './empty-state';
import { focusAndReveal } from './gamepad-navigation';
import { SkeletonRow } from './library-home';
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

type Home = Omit<Browse, 'order'> & { orders: Record<Domain, SourceDiscoveryOrder> };

function useDiscoveryRow({ source, slotId, revision }: Home, domain: Domain | 'trending', order: SourceDiscoveryOrder, query?: string) {
  const [attempt, retry] = useReducer(value => value + 1, 0);
  const request = useMemo(() => ({ source, slotId, domain, order, query, revision, attempt }),
    [source, slotId, domain, order, query, revision, attempt]);
  const [row, setRow] = useState<{ request: typeof request; page?: MergedBrowseResult; failed: boolean }>();
  // Results may stay visible on refresh, but never belong to another query or ranking.
  const current = row?.request.order === order && row.request.query === query && row.request.slotId === slotId ? row : undefined;
  useEffect(() => {
    const { source, slotId, domain, order, query } = request;
    if (query === undefined) return;
    const requestOwner = new AbortController();
    function finish(page?: MergedBrowseResult) {
      if (requestOwner.signal.aborted) return;
      const failed = !page || !!page.warnings.length;
      setRow({ request, failed, page: failed && !page?.entries.length && current?.page?.entries.length
        ? { ...current.page, warnings: page?.warnings ?? [] } : page });
    }
    void source.call('browseMerged', domain, query, { discoverySlotId: slotId, discoveryOrder: order }, requestOwner.signal)
      .then(finish, () => finish());
    return () => requestOwner.abort();
  }, [request]);
  const pending = current?.request !== request;
  return { domain, query, page: current?.page, failed: current?.failed, pending, retry };
}

type Row = ReturnType<typeof useDiscoveryRow>;

function DiscoveryWarning({ rows, retry }: { rows: Row[]; retry(): void }) {
  const t = useMessages();
  const names = [...new Set(rows.flatMap(row => row.page?.warnings ?? []))];
  return <RetryNotice pending={rows.some(row => row.pending)} retry={retry}
    message={names.length ? t('library:sourceUnavailable', { names: names.join(', ') }) : t('library:requestError')} />;
}

function DiscoveryRow({ row, actions, retry, children }: { row: Row; actions: Home; retry(rows: Row[]): void; children?: ReactNode }) {
  const t = useMessages();
  const { domain, query, page, pending, failed } = row;
  const title = t(domain === 'trending' ? 'catalog:trending' : domain === 'movie' ? 'library:movies' : 'library:shows');
  const more = domain !== 'trending' && (!query || page?.nextOffset != null) ? () => actions.browse(domain, query ?? '') : undefined;
  const loading = !page && !failed;
  if (query && !loading && !failed && !page?.entries.length) return null;
  return <section className={loading ? 'home-row home-skeleton' : 'home-row'} data-discovery={domain} data-row-key={domain} aria-busy={pending}>
    <HomeHeading title={title} busy={actions.busy} onOpen={more}>{children}</HomeHeading>
    {failed && <DiscoveryWarning rows={[row]} retry={() => retry([row])} />}
    {loading && <SkeletonRow view="poster-cards" />}
    {!query && !loading && !failed && !page?.entries.length && <p>{t(domain === 'trending' ? 'home:empty'
      : domain === 'movie' ? 'library:empty' : 'library:noShows')}</p>}
    {!!page?.entries.length && <CatalogRail count={page.entries.length} shape="poster">
      {page.entries.map(entry => <DiscoveryCard key={entry.key} entry={entry} open={actions.open} busy={actions.busy} />)}
    </CatalogRail>}
  </section>;
}

export function DiscoveryHome(props: Home) {
  const [draft, setDraft] = useState(''), [query, search] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const t = useMessages(), period = usePreference(props.source, 'trending_window', 'day');
  const trending = useDiscoveryRow(props, 'trending', period.value, !query && period.loaded ? '' : undefined);
  const movies = useDiscoveryRow(props, 'movie', props.orders.movie, query);
  const shows = useDiscoveryRow(props, 'series', props.orders.series, query);
  // A fast TV response must not skip the first movie. Never announce a miss while either row is pending or unavailable.
  const waiting = !!query && (movies.pending || !movies.page?.entries.length && shows.pending);
  const rows = [movies, shows], failed = rows.filter(row => row.failed);
  const noMatches = !!query && !rows.some(row => row.page?.entries.length);
  const unavailable = noMatches && !!failed.length && !rows.some(row => row.pending && !row.failed);
  const retried = useRef<{ query: string; domains: Row['domain'][] }>(undefined);
  function retry(targets: Row[]) {
    retried.current = { query, domains: targets.map(row => row.domain) };
    for (const row of targets) if (!row.pending) row.retry();
  }
  useLayoutEffect(() => {
    const request = retried.current;
    if (!request) return;
    if (request.query !== query) { retried.current = undefined; return; }
    if ([trending, movies, shows].some(row => request.domains.includes(row.domain) && row.pending)) return;
    retried.current = undefined;
    const input = field.current, root = input?.form?.parentElement;
    // Restore only a lost retry button. Do not interrupt a new draft or navigation.
    if (!input || !root || document.activeElement !== document.body || !input.getClientRects().length) return;
    const recovered = request.domains.map(domain =>
      root.querySelector<HTMLButtonElement>(`[data-discovery="${domain}"] .card-link:enabled`)).find(Boolean);
    focusAndReveal(recovered ?? root.querySelector<HTMLElement>('.catalog-notice button, .card-link:enabled') ?? input);
  });
  // Keep the usable results together above any partial failure.
  if (query && movies.failed && !movies.page?.entries.length) rows.reverse();
  return <>
    <BrowseSearch field={field} draft={draft} change={setDraft} query={query} loading={waiting} failed={unavailable}
      empty={noMatches && !failed.length ? t('home:noResults') : undefined}
      search={text => text === query ? retry(failed) : search(text)} />
    {!query && period.loaded && <DiscoveryRow row={trending} actions={props} retry={retry}>
      <CatalogTabs className="trend-window" selected={period.value} label={t('catalog:trending')}>
        {(['day', 'week'] as const).map(value => <button key={value} aria-pressed={period.value === value} disabled={props.busy}
          onClick={() => period.update(value)}>{t(`catalog:trend-${value}` as const)}</button>)}
      </CatalogTabs>
    </DiscoveryRow>}
    {period.failed && <p role="alert">{t('common:preferenceError')}</p>}
    {unavailable ? <DiscoveryWarning rows={failed} retry={() => retry(failed)} /> : rows.map(row =>
      <DiscoveryRow key={row.domain + query} row={row} actions={props} retry={retry} />)}
  </>;
}

function DiscoveryEpisodes({ source, entry, seasonId, spoilerBlur }: { source: Source; entry: MergedCatalogEntry; seasonId: string; spoilerBlur: boolean }) {
  const t = useMessages();
  const { episodes, error, retry } = useDiscoverySeasons(entry, useCallback(
    (slot, series, id, signal) => source.call('discoveryEpisodes', slot, series, id, signal), [source]), seasonId);
  return <>
    {error ? <RetryNotice message={t('library:requestError')} retry={retry} />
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
      <Summary item={item} locale={locale} heading={heading} />
      {entry.domain === 'series' && !!item.seasons?.length &&
        <Seasons title={item.title} seasons={item.seasons} poster={item.posterUrl} select={select} />}
      <Related source={source} item={item} enabled={false} open={(card, trigger, signal) => {
        const next = discoveryWork(entry, card);
        if (next) open(next, trigger, signal);
      }} />
    </>}
  </article>;
}
