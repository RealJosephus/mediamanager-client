import { useMessages } from '@mediamanager/i18n/react';
import { sourceBadge, type SourceName } from '@mediamanager/app-state/accounts';
import { discoveryOrders, usePreference } from '@mediamanager/app-state/preferences';
import type { SourceDiscoveryOrder } from '@mediamanager/plugin-sdk';
import { discoveryVideo, useDiscoverySeasons } from '@mediamanager/app-state/video';
import { useCallback, useEffect, useState, type ReactNode, type RefObject } from 'react';
import type { MergedBrowseResult, MergedCatalogEntry, openLibrarySource } from './library-source';
import { CatalogRail } from './catalog-rail';
import { SourceBadge } from './catalog-card';
import { Icon } from './icon';
import { LibrarySearchFields } from './library-search';
import { MediaImage } from './media-image';
import { CastList, Episode, SeasonHeading, Seasons, SeriesSeasonSplitNav, Summary, TrailerLinks } from './video-detail';

type Source = ReturnType<typeof openLibrarySource>;
type Domain = MergedCatalogEntry['domain'];
type Actions = { busy: boolean; open(entry: MergedCatalogEntry, button: HTMLButtonElement): void };

export function DiscoveryCard({ entry, busy, open, rail, sources, showBadge }: Actions & {
  entry: MergedCatalogEntry; rail?: boolean; sources?: SourceName; showBadge?: boolean;
}) {
  const t = useMessages(), [broken, fail] = useState<string>();
  const badge = sources && showBadge ? sourceBadge(entry.playableSources.length ? entry.playableSources : entry.allSources, sources) : undefined;
  const sub = [entry.year,
    sources && entry.metadataOnlyFallback && t('library:metadataOnlyBadge')]
    .filter(Boolean).join(' · ');
  return <button className={rail ? 'card-link' : 'mm-discovery-card'} disabled={busy} aria-description={badge?.title} onClick={event => open(entry, event.currentTarget)}>
    <span className={rail ? 'card-art' : 'mm-discovery-art'}>
      <MediaImage variant="card" lazy src={entry.posterUrl === broken ? undefined : entry.posterUrl}
        onError={() => fail(entry.posterUrl)} fallback={<Icon name={entry.domain === 'movie' ? 'film' : 'tv'} size={28} />} />
      {badge && <SourceBadge badge={badge} />}
    </span>
    <span className={rail ? 'card-caption' : 'mm-discovery-caption'}>
      <bdi className={rail ? undefined : 'mm-discovery-title'} lang={entry.titleLanguage} title={entry.title}>{entry.title}</bdi>
      {sub && <>{' '}<small className={rail ? undefined : 'mm-discovery-sub'} dir="auto">{sub}</small></>}
    </span>
  </button>;
}

type Browse = Actions & { source: Source; slotId?: string; browse(domain: Domain, query: string): void; order: SourceDiscoveryOrder };

export function DiscoveryOrder({ order, select, busy }: { order: SourceDiscoveryOrder; select(value: SourceDiscoveryOrder): void; busy: boolean }) {
  const t = useMessages();
  return <nav className="catalog-tabs discovery-order" aria-label={t('catalog:sort')}>
    {discoveryOrders.map(value => <button key={value} disabled={busy} aria-pressed={value === order}
      onClick={() => { if (value !== order) select(value); }}>{t(`catalog:rank-${value}` as const)}</button>)}
  </nav>;
}

function DiscoveryRow({ domain, query, source, slotId, browse, order, children, ...actions }: Browse & {
  domain: Domain | 'trending'; query: string; children?: ReactNode;
}) {
  const t = useMessages();
  const [results, setResults] = useState<MergedBrowseResult>();
  const [failed, fail] = useState(false), [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setResults(undefined);
    fail(false);
    void source.call('browseMerged', domain, query, { discoverySlotId: slotId, discoveryOrder: order }).then(page => {
      if (active) setResults(page);
    }, () => { if (active) fail(true); });
    return () => { active = false; };
  }, [source, slotId, domain, query, order, attempt]);
  return <section className="home-row" data-discovery={domain}>
    <header><h2>{domain === 'trending' ? t('catalog:trending') : !query || results?.nextOffset != null
      ? <button className="discovery-more" disabled={actions.busy} onClick={() => browse(domain, query)}>
        {t(domain === 'movie' ? 'library:movies' : 'library:shows')}<Icon name="chevron-right" size={16} /></button>
      : t(domain === 'movie' ? 'library:movies' : 'library:shows')}</h2>
      {children}</header>
    {(failed || !!results?.warnings.length) && <div role="alert" className="catalog-notice">
      {results?.warnings.length ? t('library:sourceUnavailable', { names: results.warnings.join(', ') }) : t('library:requestError')}
      <button className="secondary" onClick={() => retry(attempt + 1)}>{t('common:retry')}</button>
    </div>}
    {!results && !failed && <p role="status">{t('library:loading')}</p>}
    {results && !results.entries.length && !results.warnings.length && <p>{t(domain === 'movie' ? 'library:empty' : 'library:noShows')}</p>}
    {!!results?.entries.length && <CatalogRail count={results.entries.length} shape="poster">
      {results.entries.map(entry => <div className="media-card" key={entry.key}><DiscoveryCard rail entry={entry} {...actions} /></div>)}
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
      <LibrarySearchFields value={draft} onChange={event => { setDraft(event.target.value); if (!event.target.value) search(''); }} />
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

export function DiscoveryDetails({ entry, source, locale, heading, seasonId, select, spoilerBlur, back, label, busy }: {
  entry: MergedCatalogEntry; source: Source; locale: string; heading: RefObject<HTMLHeadingElement | null>;
  seasonId?: string; select(id?: string): void;
  spoilerBlur: boolean; back(): void; label: string; busy: boolean;
}) {
  const t = useMessages();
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
      <Summary item={item} source={source} locale={locale} heading={heading}
        context={[entry.cardServerName, t('library:metadataOnlyBadge')].join(' · ')} />
      {entry.domain === 'series' && !!item.seasons?.length &&
        <Seasons title={item.title} seasons={item.seasons} poster={item.posterUrl} select={select} />}
      <TrailerLinks trailers={item.remoteTrailers} />
      <CastList people={item.people} />
    </>}
  </article>;
}
