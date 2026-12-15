import { useLayoutEffect, useRef, useState } from 'react';
import { removalMessage, useMediaList, type ListProps } from '@mediamanager/app-state/playlists';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceListMember } from '@mediamanager/plugin-sdk';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { Icon } from './icon';
import { MediaImage } from './media-image';
import { Modal } from './modal';
import { LibraryHeading } from './library-heading';
import './library-playlists.css';

export function LibraryPlaylists(props: ListProps) {
  const { route, account, navigation, problem } = props, t = useMessages();
  const state = useMediaList(props);
  const { list, directory, removing, disabled, saved, error, loading } = state;
  const [target, drop] = useState<number>();
  const root = useRef<HTMLDivElement>(null), restored = useRef<number>(undefined);
  useLayoutEffect(() => {
    if (state.focus == null || loading || restored.current === state.focus) return;
    const element = root.current?.querySelector<HTMLButtonElement>('[data-member="' + state.focus + '"] button');
    if (element && !element.disabled) {
      element.focus(); restored.current = state.focus;
    }
  }, [state.focus, list, loading]);
  function hover(y: number) {
    const panel = root.current?.closest('dialog');
    if (!panel) return;
    const rect = panel.getBoundingClientRect();
    if (y < rect.top + 88) panel.scrollBy(0, -24);
    else if (y > rect.bottom - 72) panel.scrollBy(0, 24);
    const rows = [...panel.querySelectorAll<HTMLElement>('[data-member]')];
    const found = rows.find(node => {
      const row = node.getBoundingClientRect();
      return y >= row.top && y < row.bottom;
    });
    drop(found ? Number(found.dataset.member) : undefined);
  }
  function controls(member: SourceListMember, position: number) {
    if (!member.canMove && !member.canRemove) return null;
    const before = list?.entries[position - 1], after = list?.entries[position + 1];
    return <div className="list-tools">
      {member.canMove && <>
        <button aria-label={t('catalog:playlistMoveUp')} disabled={disabled || !before}
          onClick={() => before && state.move(member, before.index)}><Icon name="down" /></button>
        <span className="list-grip" title={t('catalog:moveItem')} aria-hidden="true"
          onPointerDown={event => {
            if (disabled || event.button || !event.isPrimary) return;
            event.currentTarget.setPointerCapture(event.pointerId); drop(member.index);
          }}
          onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) hover(event.clientY); }}
          onPointerCancel={() => drop(undefined)} onLostPointerCapture={() => drop(undefined)}
          onPointerUp={event => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            if (target !== undefined) state.move(member, target);
            drop(undefined);
          }}><Icon name="menu" /></span>
        <button aria-label={t('catalog:playlistMoveDown')} disabled={disabled || !after}
          onClick={() => after && state.move(member, after.index)}><Icon name="down" /></button>
      </>}
      {member.canRemove && <button aria-label={t('catalog:removeItem')} disabled={disabled}
        onClick={() => state.confirm(member)}><Icon name="trash" /></button>}
    </div>;
  }
  const title = route.itemIds ? t('catalog:addToPlaylist') : list?.title ?? route.title ?? t('catalog:playlistTitle');
  return <Modal title={title} hideTitle className="media-list" onCancel={state.back}>
    <div ref={root}>
      {state.feed && state.photo && <PhotoLightbox feed={state.feed} first={state.photo} close={(key, index) => {
        state.closePhoto(key); restoreThumbnail(root.current, key, index);
      }} />}
      <LibraryHeading dialog title={title} subtitle={[account.slot.serverName, account.slot.username].filter(Boolean).join(' · ')}
        action={{ label: t(navigation.nested ? 'library:musicBack' : 'common:close'), icon: navigation.nested ? 'back' : 'close',
          disabled: state.saving, run: state.back }} />
      {saved ? <p role="status">{t('catalog:playlistSaved')}</p> : <>
        {route.itemIds && <>
          <p dir="auto">{route.title}</p>
          <form onSubmit={event => { event.preventDefault(); state.create(); }}>
            <label>{t('catalog:playlistName')}<input type="text" value={state.name} autoComplete="off"
              onChange={event => state.rename(event.currentTarget.value)} disabled={state.saving} /></label>
            <button type="submit" className="primary" disabled={!state.name.trim() || disabled}>{t('catalog:playlistAddNew')}</button>
          </form>
          {!!directory?.entries.length && <p>{t('catalog:chooseList')}</p>}
        </>}
        {directory && <ul>{directory.entries.map(card => <li key={card.id}>
          <button className="member" disabled={disabled} onClick={() => state.choose(card)}>
            <Icon name={route.itemIds ? 'plus' : 'library'} /><bdi>{card.title}</bdi>
          </button>
        </li>)}</ul>}
        {directory && !directory.entries.length && !directory.next && <p>{t('catalog:playlistNone')}</p>}
        {list && <>
          {list.overview && <p dir="auto">{list.overview}</p>}
          {list.kind === 'playlist' && !list.editable && <p>{t('catalog:readOnlyList')}</p>}
          {list.total != null && <p>{list.entries.length === 1 ? t('catalog:showingOne') : t('catalog:shown', { count: list.entries.length })} / {list.total}</p>}
          <ol>{list.entries.map((member, position) => {
            const { card, index } = member, image = card.thumbUrl ?? card.posterUrl;
            return <li key={JSON.stringify([index, member.entryId, card.id])} data-member={index} data-target={target === index || undefined}>
              <button className="member" data-slide={card.kind === 'photo' ? index : undefined} disabled={disabled || card.missing} onClick={() => state.activate(member)}>
                <span>{index + 1}</span>
                {image && <span className="playlist-thumb"><MediaImage variant="micro" lazy src={image} fallback={<Icon name="film" size={16} />} /></span>}
                <span><bdi>{card.title}</bdi>
                  <small>{[card.seriesName, card.year, card.duration > 0 && formatPlaybackTime(card.duration),
                    card.played && t('library:watched'), card.missing && t('library:missing')].filter(Boolean).join(' · ')}</small>
                  {member.firstCopyOnly && <small>{t('catalog:firstCopy')}</small>}
                </span>
              </button>
              {controls(member, position)}
            </li>;
          })}</ol>
          {!list.entries.length && !list.next && <p>{t('catalog:emptyList')}</p>}
        </>}
        {(loading || state.saving) && <p role="status">{t('library:loading')}</p>}
        {problem && <p role="alert">{problem}</p>}
        {error && <p role="alert">{t(error)} <button className="secondary" disabled={disabled} onClick={state.retry}>{t('catalog:refresh')}</button></p>}
        {state.next != null && <button className="secondary" disabled={disabled} onClick={state.more}>{t('home:more')}</button>}
      </>}
    </div>
    {removing && <Modal title={t('catalog:removeItem')} alert onCancel={state.back}>
      <p dir="auto">{removing.card.title}</p><p>{t(removalMessage(removing))}</p>
      <div className="library-nav">
        <button className="secondary" onClick={state.back}>{t('common:cancel')}</button>
        <button className="primary" onClick={state.remove}>{t('catalog:playlistRemove')}</button>
      </div>
    </Modal>}
  </Modal>;
}
