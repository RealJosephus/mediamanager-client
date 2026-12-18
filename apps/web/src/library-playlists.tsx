import { useLayoutEffect, useRef } from 'react';
import { catalogCount } from '@mediamanager/app-state/catalog';
import { listMemberCaption, removalMessage, useMediaList, type ListProps } from '@mediamanager/app-state/playlists';
import { artwork, cardIcon } from '@mediamanager/app-state/home';
import { mediaHeading } from '@mediamanager/app-state/video';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceListMember } from '@mediamanager/plugin-sdk';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { Icon } from './icon';
import { MediaImage } from './media-image';
import { CardProgress, watchedPercent } from './card-flag';
import { HoverTitle } from './hover-title';
import { Confirmation, Modal } from './modal';
import { ListCreationForm } from './media-list';
import { EmptyState } from './empty-state';
import { CatalogEmptyState } from './catalog-card';
import { ListItemTools, scrollMediaList, useListReorder } from './list-reorder';

export function LibraryPlaylists(props: ListProps) {
  const { route, account, problem } = props, t = useMessages();
  const state = useMediaList(props);
  const { list, directory, removing, disabled, saved, error, loading } = state;
  const reorder = useListReorder(disabled, scrollMediaList);
  const header = useRef<HTMLElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null), retrying = useRef(false);
  useLayoutEffect(() => {
    if (disabled || saved || state.photo) return;
    if (error) { retry.current?.focus(); return; }
    const index = state.focus, reload = retrying.current;
    retrying.current = false;
    if (index == null && !reload) return;
    const panel = root.current;
    if (!panel || panel.contains(document.activeElement)) return;
    const rows = [...panel.querySelectorAll<HTMLButtonElement>('[data-member] .member:enabled')];
    const row = rows.find(button => Number(button.closest('li')?.dataset.member) >= (index ?? 0)) ?? rows.at(-1);
    const field = index == null && panel.querySelector<HTMLInputElement>('input:enabled');
    const element = field || row || header.current?.querySelector<HTMLButtonElement>('button:enabled');
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: 'nearest' });
  }, [state.focus, list, directory, disabled, saved, state.photo, error]);
  function controls(member: SourceListMember, position: number, label: string) {
    if (!member.canMove && !member.canRemove) return null;
    const before = list?.entries[position - 1], after = list?.entries[position + 1];
    return <ListItemTools title={label} disabled={disabled} move={member.canMove ? {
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
        {!!directory?.entries.length && <ul>{directory.entries.map((card, index) => <li key={card.id} data-member={index}>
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
            const { card, index } = member, { heading, text, code, name, info, note } = listMemberCaption(member, t);
            return <li key={JSON.stringify([index, member.entryId, card.id])} data-member={index} {...reorder.row(index)}>
              <button className="member" data-slide={card.kind === 'photo' ? index : undefined} disabled={disabled || card.missing} onClick={() => state.activate(member)}>
                <span className="list-number">{index + 1}</span>
                <span className="playlist-thumb" aria-hidden="true">
                  <MediaImage variant="micro" lazy src={artwork(card, 'landscape')} fallback={<Icon name={cardIcon[card.kind]} size={18} />} />
                  <CardProgress percent={watchedPercent(card)} />
                </span>
                <span><HoverTitle lang={card.titleLanguage}>{heading}</HoverTitle>
                  {(code || name || info) && <small className="member-info">
                    {code && <span>{code}</span>}
                    {name && <span dir="auto">{name}</span>}
                    {info && <span dir="auto">{info}</span>}
                  </small>}
                  {note && <small>{note}</small>}
                </span>
              </button>
              {controls(member, position, text)}
            </li>;
          })}</ol>
          {!list.entries.length && !list.next && <EmptyState icon="list-tree" title={t('catalog:emptyList')} />}
        </>}
        {(loading || state.saving) && <p role="status">{t('library:loading')}</p>}
        {problem && <p role="alert">{problem}</p>}
        {error && <div role="alert" className="catalog-notice">
          <span>{t(error)}</span>
          <button ref={retry} className="secondary" disabled={disabled}
            onClick={() => { retrying.current = true; state.retry(); }}>{t('catalog:refresh')}</button>
        </div>}
        {state.next != null && !error && <button className="secondary" disabled={disabled} onClick={state.more}>{t('home:more')}</button>}
      </>}
    </div>
    {removing && <Confirmation title={t('catalog:removeItem')} onCancel={state.back}
      action={{ label: t('catalog:playlistRemove'), danger: true, run: state.remove }}>
      <p dir="auto">{mediaHeading(removing.card).text}</p><p>{t(removalMessage(removing))}</p>
    </Confirmation>}
  </Modal>;
}
