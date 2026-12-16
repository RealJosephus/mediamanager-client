import { useMessages } from '@mediamanager/i18n/react';
import { sourceBadge, type SourceName } from '@mediamanager/app-state/accounts';
import { discoveryOrders, usePreference } from '@mediamanager/app-state/preferences';
import type { SourceDiscoveryOrder } from '@mediamanager/plugin-sdk';
import { discoveryVideo, useDiscoverySeasons } from '@mediamanager/app-state/video';
import { useCallback, useEffect, useState, type ReactNode, type RefObject } from 'react';
import type { MergedBrowseResult, MergedCatalogEntry, openLibrarySource } from './library-source';
import { CatalogRail } from './catalog-rail';
import { BrowseCard } from './catalog-card';
import { HomeHeading, SkeletonRow } from './library-home';
import { Icon } from './icon';
import { LibrarySearchFields } from './library-search';
import { CastList, Episode, SeasonHeading, Seasons, SeriesSeasonSplitNav, Summary, TrailerLinks, WorksDialog } from './video-detail';

type Source = ReturnType<typeof openLibrarySource>;
type Domain = MergedCatalogEntry['domain'];
type Actions = { busy: boolean; open(entry: MergedCatalogEntry, button: HTMLButtonElement): void };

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
  return <nav className="catalog-tabs discovery-order" aria-label={t('catalog:sort')}>
    {discoveryOrders.map(value => <button key={value} disabled={busy} aria-pressed={value === order}
      onClick={() => { if (value !== order) select(value); }}>{t(series && value === 'release' ? 'catalog:rank-series' : `catalog:rank-${value}` as const)}</button>)}
  </nav>;
}

function DiscoveryRow({ domain, query, source, slotId, revision, browse, order, children, ...actions }: Browse & {
  domain: Domain | 'trending'; query: string; children?: ReactNode;
}) {
  const t = useMessages();
  const [row, setRow] = useState<{ order: SourceDiscoveryOrder; page: MergedBrowseResult }>();
  const results = row?.order === order ? row.page : undefined;
  const [failed, fail] = useState(false), [attempt, retry] = useState(0);
  const [pending, setPending] = useState(true);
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
  return <>
    <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); search(draft.trim()); }}>
      <LibrarySearchFields value={draft} onChange={value => { setDraft(value); if (!value) search(''); }} />
    </form>
    {!query && period.loaded && <DiscoveryRow {...props} domain="trending" order={period.value} query="">
      <nav className="catalog-tabs trend-window" aria-label={t('catalog:trending')}>
        {(['day', 'week'] as const).map(value => <button key={value} aria-pressed={period.value === value} disabled={props.busy}
          onClick={() => period.update(value)}>{t(`catalog:trend-${value}` as const)}</button>)}
      </nav>
    </DiscoveryRow>}
    {period.failed && <p role="alert">{t('common:preferenceError')}</p>}
    {(['movie', 'series'] as const).map(domain =>
      <DiscoveryRow key={domain + query} {...props} domain={domain} query={query} order={orders[domain]} />)}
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

export function DiscoveryDetails({ entry, source, locale, heading, seasonId, select, spoilerBlur, back, label, busy, open, initialPerson }: {
  open(entry: MergedCatalogEntry, trigger: HTMLButtonElement, personId: string): void; initialPerson?: string;
  entry: MergedCatalogEntry; source: Source; locale: string; heading: RefObject<HTMLHeadingElement | null>;
  seasonId?: string; select(id?: string): void;
  spoilerBlur: boolean; back(): void; label: string; busy: boolean;
}) {
  const t = useMessages();
  const item = discoveryVideo(entry);
  const [person, setPerson] = useState<NonNullable<typeof item.people>[number]>();
  // Reopen only after the parent sheet has restored the cast button and its scroll position.
  useEffect(() => {
    if (initialPerson) setPerson(item.people?.find(row => row.id === initialPerson));
  }, [initialPerson]);
  const provider = entry.allSources.find(row => row.slotId === entry.targetSlotId && !row.playable);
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
      <TrailerLinks trailers={item.remoteTrailers} />
      <CastList people={item.people} select={provider ? setPerson : undefined} />
      {person && provider && <WorksDialog source={source} slotId={provider.slotId} itemId={entry.targetItemId}
        person={person} discovery={entry.domain} close={() => setPerson(undefined)} open={(card, trigger) => {
          if (card.kind !== 'movie' && card.kind !== 'series') return;
          open({
            key: JSON.stringify([provider.slotId, card.kind, card.id]), domain: card.kind,
            title: card.title, year: card.year, overview: card.overview, posterUrl: card.posterUrl,
            providerIds: card.providerIds ?? {}, cardSlotId: provider.slotId, cardServerName: provider.serverName,
            targetSlotId: provider.slotId, targetItemId: card.id, playable: false, metadataOnlyFallback: true,
            playableSources: [], allSources: [{ ...provider, title: card.title, itemId: card.id }],
          }, trigger, person.id);
        }} />}
    </>}
  </article>;
}
