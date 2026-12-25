import { accountChoices } from '@mediamanager/app-state/accounts';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import type { FileNavigation } from '@mediamanager/app-state/files';
import { useMessages } from '@mediamanager/i18n/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './icon';
import { IconButton, LibraryHeading } from './library-heading';
import { BrowseSearch } from './library-search';
import { ChoiceMenu } from './selection-controls';
import './library-files.css';

const pageSize = 80;

export function LibraryFiles({ files }: { files: FileNavigation }) {
  const { directory, slot, slots, query, draft, busy, nested, back, jump, error, refresh } = files;
  const t = useMessages();
  const list = useRef<HTMLUListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const path = useRef<HTMLElement>(null);
  useBackAction('page', back, nested ? 2 : 1);
  useLayoutEffect(() => {
    if (path.current) path.current.lastElementChild?.scrollIntoView({ block: 'nearest', inline: 'end' });
    if (!list.current?.querySelector('[data-return]')) heading.current?.focus();
  }, [directory]);
  const root = t('library:serverFiles');
  return <section className="server-library library-page server-files" aria-busy={busy}>
    <LibraryHeading heading={heading} title={nested ? directory!.trail.at(-1)! : root}
      subtitle={slots.length === 1 && accountChoices(slots, files.locale)[0]?.label}
      action={{ run: back, label: t('library:musicBack') }}>
      {slot && slots.length > 1 && <ChoiceMenu<string> hideLabel label={t('library:activeSource')} value={slot.slotId}
        choices={accountChoices(slots, files.locale)} onChange={files.select} />}
      <IconButton icon="reload" label={t('catalog:refresh')} disabled={busy} onClick={refresh} />
    </LibraryHeading>
    {directory && nested && <nav ref={path} aria-label={t('catalog:folderPath')}>
      {directory.trail.map((name, level) => <button key={level} type="button" disabled={busy}
        aria-current={level === directory.trail.length - 1 ? 'location' : undefined} onClick={() => jump(level)}>
        {level > 0 && <span aria-hidden="true">/</span>}<bdi>{level ? name : root}</bdi>
      </button>)}
    </nav>}
    {directory && <BrowseSearch shortcut label={t('library:searchFolder')} draft={draft} change={files.setDraft}
      query={query} search={files.search} results={list} busy={busy} failed={!!error}
      empty={files.rows.length ? undefined : t('home:noResults')} />}
    {busy && <p role="status">{t('library:loading')}</p>}
    {error && <div role="alert">{t(error)} <button className="secondary" onClick={refresh}>{t('catalog:refresh')}</button>
      {nested && <button className="secondary" onClick={() => jump(0)}>{root}</button>}</div>}
    {directory && !busy && !error && !query && !files.rows.length && <p role="status">{t('catalog:folderItems', { count: 0 })}</p>}
    {directory && <FileRows key={JSON.stringify([directory.revision, query])} files={files} list={list} />}
  </section>;
}

function FileRows({ files, list }: { files: FileNavigation; list: React.RefObject<HTMLUListElement | null> }) {
  const t = useMessages();
  const [page, changePage] = useState(Math.floor(files.position / pageSize));
  const last = Math.max(0, Math.ceil(files.rows.length / pageSize) - 1);
  const offset = Math.min(page, last) * pageSize;
  const first = useRef(true);
  useLayoutEffect(() => {
    const target = list.current?.querySelector<HTMLButtonElement>(first.current ? '[data-return]' : 'button:enabled');
    first.current = false;
    if (!target && page) list.current?.scrollIntoView({ block: 'start' });
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
  }, [page]);
  return <>
    <ul className="file-rows" ref={list} aria-label={t('catalog:folderItems', { count: files.rows.length })}>
      {files.rows.slice(offset, offset + pageSize).map(({ entry, index, matches }, position) => {
        const info = files.describe(entry);
        const content = <>
          <Icon name={entry.kind === 'directory' ? 'folder' : entry.kind === 'video' ? 'film' : 'file'} />
          <span>
            <bdi>{entry.name}</bdi>
            {!!matches.length && <small aria-label={t('library:matchedFiles')}>
              {matches.map(name => <bdi key={name}>{name}</bdi>)}
            </small>}
          </span>
          {info && <small><bdi>{info}</bdi></small>}
        </>;
        return <li key={entry.name}>{entry.kind === 'file' ? <div>{content}</div> :
          <button type="button" data-return={files.returning && position + offset === files.position || undefined}
            aria-disabled={files.busy} onClick={() => files.visit(index)}>{content}</button>}</li>;
      })}
    </ul>
    {!!last && <footer>
      <IconButton icon="back" label={t('home:previous')} disabled={!page} onClick={() => changePage(page - 1)} />
      <bdi>{(page + 1).toLocaleString(files.locale)} / {(last + 1).toLocaleString(files.locale)}</bdi>
      <IconButton icon="forward" label={t('home:next')} disabled={page >= last} onClick={() => changePage(page + 1)} />
    </footer>}
  </>;
}
