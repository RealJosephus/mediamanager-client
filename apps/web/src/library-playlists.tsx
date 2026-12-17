import { useLayoutEffect, useRef } from 'react';
import { catalogCount } from '@mediamanager/app-state/catalog';
import { removalMessage, useMediaList, type ListProps } from '@mediamanager/app-state/playlists';
import { cardIcon } from '@mediamanager/app-state/home';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceListMember } from '@mediamanager/plugin-sdk';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { Icon } from './icon';
import { MediaImage } from './media-image';
import { Confirmation, Modal } from './modal';
import { ListCreationForm } from './media-list';
import { EmptyState } from './empty-state';
import { CatalogEmptyState } from './catalog-card';
import { ListItemTools, useListReorder } from './list-reorder';

export function LibraryPlaylists(props: ListProps) {
  const { route, account, problem } = props, t = useMessages();
  const state = useMediaList(props);
  const { list, directory, removing, disabled, saved, error, loading } = state;
  const reorder = useListReorder(disabled, scrollWhileDragging);
  const header = useRef<HTMLElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null), restored = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (state.saving) { restored.current = null; return; }
    if (loading) return;
    if (error) { retry.current?.focus(); return; }
    if (state.focus == null || !list) return;
    const target = list.entries.find(row => row.index === state.focus) ?? list.entries.at(-1);
    const element = (target && root.current?.querySelector<HTMLButtonElement>('[data-member="' + target.index + '"] .member:enabled')) ??
      header.current?.querySelector<HTMLButtonElement>('button:enabled');
    if (element && restored.current !== element) {
      element.focus(); restored.current = element;
    }
  }, [state.focus, list, loading, state.saving, error]);
  function scrollWhileDragging(y: number) {
    const panel = root.current?.closest('dialog');
    if (!panel) return;
    const rect = panel.getBoundingClientRect();
    const top = header.current?.getBoundingClientRect().bottom ?? rect.top;
    if (y < top + 24) panel.scrollBy(0, -24);
    else if (y > rect.bottom - 72) panel.scrollBy(0, 24);
  }
  function controls(member: SourceListMember, position: number) {
    if (!member.canMove && !member.canRemove) return null;
    const before = list?.entries[position - 1], after = list?.entries[position + 1];
    return <ListItemTools title={member.card.title} disabled={disabled} move={member.canMove ? {
      up: before && (() => state.move(member, before.index)), down: after && (() => state.move(member, after.index)),
    } : undefined} remove={member.canRemove ? { label: t('catalog:removeItem'), run: () => state.confirm(member) } : undefined}>
      {member.canMove && reorder.handle(member.index, to => state.move(member, to), t('catalog:moveItem'))}
    </ListItemTools>;
  }
  const title = route.itemIds ? t('catalog:addToPlaylist') : list?.title ?? route.title ?? t('catalog:playlistTitle');
  const subtitle = [account.slot.serverName, account.slot.username].filter(Boolean).join(' · ');
  return <Modal title={title} navigation={{ icon: 'back', subtitle, ref: header, disabled: state.saving }}
    className={route.id ? 'media-list media-list-detail' : 'media-list'} onCancel={state.back}
    dismissOnBackdrop={!state.saving && (!!saved || !state.name.trim())}>
    <div ref={root}>
      {state.feed && state.photo && <PhotoLightbox feed={state.feed} first={state.photo} close={(key, index) => {
        state.closePhoto(key); restoreThumbnail(root.current, key, index);
      }} />}
      {saved ? <EmptyState icon="check" title={t('catalog:playlistSaved')} hint={saved.title || route.title}>
        <button className="primary" type="button" autoFocus onClick={state.back}>{t('common:done')}</button>
      </EmptyState> : <>
        {route.itemIds && <>
          <p className="playlist-selection" dir="auto">{route.title}</p>
          <ListCreationForm label={t('catalog:playlistName')} action={t('catalog:playlistAddNew')}
            name={state.name} rename={state.rename} create={state.create} disabled={disabled} busy={state.saving} />
          {!!directory?.entries.length && <p>{t('catalog:chooseList')}</p>}
        </>}
        {!!directory?.entries.length && <ul>{directory.entries.map(card => <li key={card.id}>
          <button className="member" disabled={disabled} onClick={() => state.choose(card)}>
            <Icon name={route.itemIds ? 'plus' : 'list-tree'} size={18} /><bdi>{card.title}</bdi>
          </button>
        </li>)}</ul>}
        {!route.itemIds && directory && !directory.entries.length && !directory.next &&
          <CatalogEmptyState tab="playlists" canEdit={account.model.playlists} />}
        {list && <>
          {list.overview && <p dir="auto">{list.overview}</p>}
          {list.kind === 'playlist' && !list.editable && <p>{t('catalog:readOnlyList')}</p>}
          {list.total != null && list.total > 0 && <p>{catalogCount(list.entries.length, t, list.total)}</p>}
          <ol className="list-rows">{list.entries.map((member, position) => {
            const { card, index } = member, image = card.thumbUrl ?? card.posterUrl;
            return <li key={JSON.stringify([index, member.entryId, card.id])} data-member={index} {...reorder.row(index)}>
              <button className="member" data-slide={card.kind === 'photo' ? index : undefined} disabled={disabled || card.missing} onClick={() => state.activate(member)}>
                <span className="list-number">{index + 1}</span>
                {image && <span className="playlist-thumb"><MediaImage variant="micro" lazy src={image} fallback={<Icon name={cardIcon[card.kind]} size={16} />} /></span>}
                <span><bdi>{card.title}</bdi>
                  <small>{[card.seriesName, card.year, card.duration > 0 && formatPlaybackTime(card.duration),
                    card.played && t('library:watched'), card.missing && t('library:missing')].filter(Boolean).join(' · ')}</small>
                  {member.firstCopyOnly && <small>{t('catalog:firstCopy')}</small>}
                </span>
              </button>
              {controls(member, position)}
            </li>;
          })}</ol>
          {!list.entries.length && !list.next && <EmptyState icon="list-tree" title={t('catalog:emptyList')} />}
        </>}
        {(loading || state.saving) && <p role="status">{t('library:loading')}</p>}
        {problem && <p role="alert">{problem}</p>}
        {error && <p role="alert">{t(error)} <button ref={retry} className="secondary" disabled={disabled} onClick={state.retry}>{t('catalog:refresh')}</button></p>}
        {state.next != null && <button className="secondary" disabled={disabled} onClick={state.more}>{t('home:more')}</button>}
      </>}
    </div>
    {removing && <Confirmation title={t('catalog:removeItem')} onCancel={state.back}
      action={{ label: t('catalog:playlistRemove'), danger: true, run: state.remove }}>
      <p dir="auto">{removing.card.title}</p><p>{t(removalMessage(removing))}</p>
    </Confirmation>}
  </Modal>;
}
