import { deviceFormats, useMessages } from '@mediamanager/i18n/react';
import { formatDateShort } from '@mediamanager/i18n';
import { sourceBadge, type SourceName } from '@mediamanager/app-state/accounts';
import { discoveryOrders, usePreference } from '@mediamanager/app-state/preferences';
import type { SourceDiscoveryOrder } from '@mediamanager/plugin-sdk';
import { discoveryVideo, useDiscoverySeasons } from '@mediamanager/app-state/video';
import { useCallback, useEffect, useState, type ReactNode, type RefObject } from 'react';
import type { MergedBrowseResult, MergedCatalogEntry, openLibrarySource } from './library-source';
import { CatalogRail } from './catalog-rail';
import { Icon } from './icon';
import { ChoiceMenu } from './selection-controls';
import { LibrarySearchFields } from './library-search';
import { CastList, Episode, Summary, TrailerLinks } from './video-detail';

type Source = ReturnType<typeof openLibrarySource>;
type Domain = MergedCatalogEntry['domain'];
type Actions = { busy: boolean; open(entry: MergedCatalogEntry, button: HTMLButtonElement): void };

export function DiscoveryCard({ entry, busy, open, rail, sources }: Actions & {
  entry: MergedCatalogEntry; rail?: boolean; sources?: SourceName;
}) {
  const t = useMessages(), [broken, fail] = useState<string>();
  const badge = sources && sourceBadge(entry.playableSources.length ? entry.playableSources : entry.allSources, sources);
  // Release dates are calendar dates. Do not shift them into yesterday in western time zones.
  const date = entry.premiereDate?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  const sub = [date && !entry.playable ? formatDateShort(date + 'T12:00:00', deviceFormats().formatLocale) : entry.year,
    sources && entry.metadataOnlyFallback && t('library:metadataOnlyBadge')]
    .filter(Boolean).join(' · ');
  return <button className={rail ? 'card-link' : 'mm-discovery-card'} disabled={busy} aria-description={badge?.title} onClick={event => open(entry, event.currentTarget)}>
    <span className={rail ? 'card-art' : 'mm-discovery-art'}>
      {entry.posterUrl && entry.posterUrl !== broken ? <img src={entry.posterUrl} alt="" loading="lazy"
        referrerPolicy="no-referrer" onError={() => fail(entry.posterUrl)} /> : <Icon name={entry.domain === 'movie' ? 'film' : 'tv'} size={28} />}
      {badge && <bdi className="card-source" aria-hidden="true" dir="ltr" title={badge.title}>{badge.text}</bdi>}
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
    <header><h2>{domain === 'trending' ? t('catalog:trending') : results?.nextOffset != null
      ? <button className="discovery-more" onClick={() => browse(domain, query)}>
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
  orders: Record<Domain, { value: SourceDiscoveryOrder; update(order: SourceDiscoveryOrder): void }>;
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
    {(['movie', 'series'] as const).map(domain => <DiscoveryRow key={domain + query} {...props} domain={domain} query={query} order={orders[domain].value}>
      {!query && <ChoiceMenu<SourceDiscoveryOrder> label={t('catalog:sort')} hideLabel className="media-scope" disabled={props.busy}
        choices={discoveryOrders.map(value => ({ value, label: t(`catalog:rank-${value}` as const) }))}
        onChange={orders[domain].update} value={orders[domain].value} />}
    </DiscoveryRow>)}
  </>;
}

function DiscoverySeasons({ source, entry, spoilerBlur }: { source: Source; entry: MergedCatalogEntry; spoilerBlur: boolean }) {
  const t = useMessages();
  const { choices, season, episodes, select, error, retry } = useDiscoverySeasons(entry, useCallback(
    (slot, series, id) => source.call('discoveryEpisodes', slot, series, id), [source]));
  if (!season) return null;
  return <>
    {choices.length > 1 ? <ChoiceMenu label={t('library:season')} hideLabel value={season}
      choices={choices} onChange={select} /> : <h2>{choices[0]?.label}</h2>}
    {error ? <div role="alert" className="catalog-notice">{t('library:requestError')}
      <button className="secondary" onClick={retry}>{t('common:retry')}</button></div>
      : !episodes ? <p role="status">{t('library:loading')}</p>
        : !episodes.length ? <p>{t('library:noEpisodes')}</p>
          : <ul className="episode-list">{episodes.map(row => <Episode key={row.id} entry={row} busy={false}
            spoilerBlur={spoilerBlur} code={row.episodeNumber == null ? '' : t('library:episodeNumber', { episode: row.episodeNumber })} />)}</ul>}
  </>;
}

export function DiscoveryDetails({ entry, source, locale, heading, spoilerBlur, back, label, busy }: {
  entry: MergedCatalogEntry; source: Source; locale: string; heading: RefObject<HTMLHeadingElement | null>;
  spoilerBlur: boolean; back(): void; label: string; busy: boolean;
}) {
  const t = useMessages();
  const item = discoveryVideo(entry);
  return <article className="library-detail">
    <div className="library-detail-actions">
      <button className="secondary detail-back" title={label} disabled={busy} onClick={back}><Icon name="back" /><span>{label}</span></button>
    </div>
    <Summary item={item} source={source} locale={locale} heading={heading}
      context={[entry.cardServerName, t('library:metadataOnlyBadge')].join(' · ')} />
    {entry.domain === 'series' && <DiscoverySeasons entry={entry} source={source} spoilerBlur={spoilerBlur} />}
    <TrailerLinks trailers={item.remoteTrailers} />
    <CastList people={item.people} />
  </article>;
}
