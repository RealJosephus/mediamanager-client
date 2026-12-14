import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useState, type RefObject } from 'react';
import type { LibraryEpisode, MergedBrowseResult, MergedCatalogEntry, openLibrarySource } from './library-source';
import { CatalogRail } from './catalog-rail';
import { Icon } from './icon';
import { ChoiceMenu } from './selection-controls';
import { LibrarySearchFields } from './library-search';
import { CastList, Episode, Summary, TrailerLinks } from './video-detail';

type Source = ReturnType<typeof openLibrarySource>;
type Domain = MergedCatalogEntry['domain'];
type Actions = { busy: boolean; open(entry: MergedCatalogEntry, button: HTMLButtonElement): void };

export function DiscoveryCard({ entry, busy, open, rail, merged }: Actions & {
  entry: MergedCatalogEntry; rail?: boolean; merged?: boolean;
}) {
  const t = useMessages(), [broken, fail] = useState<string>();
  const sub = [entry.year, merged && (entry.metadataOnlyFallback ? t('library:metadataOnlyBadge') : entry.cardServerName)]
    .filter(Boolean).join(' · ');
  return <button className={rail ? 'card-link' : 'mm-discovery-card'} disabled={busy} onClick={event => open(entry, event.currentTarget)}>
    <span className={rail ? 'card-art' : 'mm-discovery-art'}>
      {entry.posterUrl && entry.posterUrl !== broken ? <img src={entry.posterUrl} alt="" loading="lazy"
        referrerPolicy="no-referrer" onError={() => fail(entry.posterUrl)} /> : <Icon name={entry.domain === 'movie' ? 'film' : 'tv'} size={28} />}
    </span>
    <span className={rail ? 'card-caption' : 'mm-discovery-caption'}>
      <bdi className={rail ? undefined : 'mm-discovery-title'} lang={entry.titleLanguage} title={entry.title}>{entry.title}</bdi>
      {sub && <>{' '}<small className={rail ? undefined : 'mm-discovery-sub'} dir="auto">{sub}</small></>}
    </span>
  </button>;
}

type Browse = Actions & { source: Source; slotId?: string; browse(domain: Domain, query: string): void };

function DiscoveryRow({ domain, query, source, slotId, browse, ...actions }: Browse & { domain: Domain; query: string }) {
  const t = useMessages();
  const [results, setResults] = useState<MergedBrowseResult>();
  const [failed, fail] = useState(false), [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    fail(false);
    void source.call('browseMerged', domain, query, { discoverySlotId: slotId }).then(page => {
      if (active) setResults(page);
    }, () => { if (active) fail(true); });
    return () => { active = false; };
  }, [source, slotId, domain, query, attempt]);
  return <section className="home-row">
    <header><h2>{t(domain === 'movie' ? 'library:movies' : 'library:shows')}</h2>
      {results?.nextOffset != null && <button className="discovery-more" onClick={() => browse(domain, query)}>
        {t('workspace:more')}<Icon name="chevron-right" size={16} /></button>}</header>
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

export function DiscoveryHome(props: Browse) {
  const [draft, setDraft] = useState(''), [query, search] = useState('');
  return <>
    <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); search(draft.trim()); }}>
      <LibrarySearchFields value={draft} onChange={event => { setDraft(event.target.value); if (!event.target.value) search(''); }} />
    </form>
    {(['movie', 'series'] as const).map(domain => <DiscoveryRow key={domain + query} {...props} domain={domain} query={query} />)}
  </>;
}

function DiscoverySeasons({ source, entry, spoilerBlur }: { source: Source; entry: MergedCatalogEntry; spoilerBlur: boolean }) {
  const t = useMessages();
  const seasons = entry.discoveryDetail?.seasons ?? [];
  const [season, select] = useState(() => (seasons.find(row => row.number !== 0) ?? seasons[0])?.id);
  const [episodes, show] = useState<readonly LibraryEpisode[]>();
  const [attempt, retry] = useState(0), [error, fail] = useState(false);
  useEffect(() => {
    if (!season) return;
    let active = true;
    fail(false);
    void source.call('discoveryEpisodes', entry.targetSlotId, entry.targetItemId, season).then(
      rows => { if (active) show(rows); }, () => { if (active) fail(true); });
    return () => { active = false; };
  }, [source, entry.targetSlotId, entry.targetItemId, season, attempt]);
  if (!season) return null;
  return <>
    {seasons.length > 1 ? <ChoiceMenu label={t('library:season')} hideLabel value={season}
      choices={seasons.map(row => {
        const name = row.name.trim();
        const seasonLabel = row.number ? t('library:seasonNumber', { number: row.number }) : '';
        const named = name === entry.title || name === row.id ? '' : name;
        return { value: row.id, label: seasonLabel && !name.includes(String(row.number))
          ? [seasonLabel, named].filter(Boolean).join(' · ') : named || seasonLabel || name };
      })}
      onChange={id => { if (id !== season) { show(undefined); select(id); } }} /> : <h2>{seasons[0]?.name}</h2>}
    {error ? <div role="alert" className="catalog-notice">{t('library:requestError')}
      <button className="secondary" onClick={() => retry(attempt + 1)}>{t('common:retry')}</button></div>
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
  const item = { id: entry.targetItemId, duration: 0, position: 0, ...entry.discoveryDetail,
    title: entry.title, titleLanguage: entry.titleLanguage, year: entry.year, posterUrl: entry.posterUrl,
    overview: entry.overview, overviewLanguage: entry.overviewLanguage };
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
