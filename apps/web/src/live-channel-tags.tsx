import { useChannelTagPicker, type ChannelTagFilter } from '@mediamanager/app-state/live-tv';
import { useMessages } from '@mediamanager/i18n/react';
import { useRef, useState } from 'react';
import { RetryNotice } from './empty-state';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import { Modal } from './modal';
import { SearchField } from './search-field';

export function ChannelTags({ filter }: { filter: ChannelTagFilter }) {
  const t = useMessages(), [open, show] = useState(false);
  const title = t('library:channelTags');
  const summary = filter.selected.map(tag => tag.name).join(' · ');
  return <>
    <IconButton icon="filter" label={title} className="live-filter-button" aria-haspopup="dialog" aria-expanded={open}
      caption={title} aria-description={summary || undefined} aria-pressed={!!summary} onClick={() => show(true)} />
    {open && <Picker filter={filter} close={() => show(false)} />}
  </>;
}

function Picker({ filter, close }: { filter: ChannelTagFilter; close(): void }) {
  const t = useMessages(), picker = useChannelTagPicker(filter);
  const search = useRef<HTMLInputElement>(null);
  const clear = () => { picker.setText(''); picker.search(''); search.current?.focus(); };
  return <Modal title={t('library:channelTags')} className="live-tag-picker" onCancel={close} dismissOnBackdrop>
    <form className="live-tag-search" onSubmit={event => {
      event.preventDefault(); picker.search(picker.text); search.current?.blur();
    }}>
      <div>
        <SearchField type="search" dir="auto" label={t('library:search')} ref={search} clear={clear}
          value={picker.text} onChange={event => {
            picker.setText(event.target.value);
            if (!event.target.value && picker.query) picker.search('');
          }} />
      </div>
      <button type="submit" className="secondary" aria-label={t('library:search')}><Icon name="search" /></button>
    </form>
    <div className="live-tag-results" data-scroll="" key={JSON.stringify([picker.query, picker.entries[0]?.id])}>
      {picker.draft.length > 0 && <div className="live-tag-summary">
        <span dir="auto">{picker.draft.map(tag => tag.name).join(' · ')}</span>
        <button type="button" className="secondary" onClick={picker.clear}>{t('catalog:clearSelection')}</button>
      </div>}
      {picker.loading ? <p role="status">{t('library:loading')}</p>
        : picker.error ? <RetryNotice message={t(picker.error)} pending={false} retry={picker.retry} />
          : !picker.entries.length && <p role="status">{t(picker.query ? 'home:noResults' : 'library:noChannelTags')}</p>}
      {picker.entries.map(tag => <button key={tag.id} type="button" role="checkbox" aria-checked={picker.has(tag.id)}
        onClick={() => picker.toggle(tag)}>
        <span aria-hidden="true">{picker.has(tag.id) && <Icon name="check" size={16} />}</span>
        <bdi dir="auto">{tag.name}</bdi>
      </button>)}
    </div>
    <footer className="dialog-actions">
      {(picker.previous || picker.next) && <nav>
        <IconButton icon="chevron-left" label={t('library:previousPage')} disabled={picker.loading || !picker.previous}
          onClick={picker.previous} />
        <IconButton icon="chevron-right" label={t('library:nextPage')} disabled={picker.loading || !picker.next}
          onClick={picker.next} />
      </nav>}
      <button type="button" className="secondary" onClick={close}>{t('common:cancel')}</button>
      <button type="button" className="primary" onClick={() => { picker.save(); close(); }}>{t('common:apply')}</button>
    </footer>
  </Modal>;
}
