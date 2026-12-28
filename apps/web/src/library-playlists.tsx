import { useLayoutEffect, useRef } from 'react';
import { catalogCount } from '@mediamanager/app-state/catalog';
import { listMemberCaption, useMediaList, type ListProps } from '@mediamanager/app-state/playlists';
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
import { ListCreationForm, ListOption } from './media-list';
import { moveMenuFocus } from './selection-controls';
import { EmptyState, PageFooter } from './empty-state';
import { usePageAction } from './library-search';
import { CatalogEmptyState } from './catalog-card';
import { ListItemTools, useListReorder } from './list-reorder';
import { IconButton } from './library-heading';
import { PlaylistSettings } from './playlist-settings';
import { DevicePanel } from './device-playback';

export function LibraryPlaylists(props: ListProps) {
  const { route, account, problem } = props, t = useMessages();
  const state = useMediaList(props);
  const { list, directory, removing, disabled, saved, error, loading } = state;
  const mixing = state.mixNotice === 'library:loading';
  const reorder = useListReorder(disabled);
  const header = useRef<HTMLElement>(null);
  const root = useRef<HTMLDivElement>(null), intent = useRef<'page' | 'reload'>(undefined);
  const { action, request } = usePageAction(root, loading, '[data-member] .member:enabled', header, route);
  function page(load: () => void) {
    request(() => { intent.current = 'page'; load(); });
  }
  const createTrigger = useRef<HTMLButtonElement>(null), wasCreating = useRef(false);
  useLayoutEffect(() => {
    if (wasCreating.current && !state.creating) createTrigger.current?.focus();
    wasCreating.current = state.creating;
  }, [state.creating]);
  useLayoutEffect(() => {
    if (props.busy || state.saving || loading || saved || state.photo) return;
    const pending = intent.current;
    intent.current = undefined;
    // The shared page action already respected any intervening focus change.
    if (pending === 'page' || pending === 'reload' && header.current?.contains(document.activeElement)) return;
    if (error) { action.current?.focus(); return; }
    const index = state.focus, reload = pending === 'reload';
    if (index == null && !reload) return;
    const panel = root.current;
    if (!panel || panel.contains(document.activeElement)) return;
    const rows = [...panel.querySelectorAll<HTMLButtonElement>('[data-member] .member:enabled')];
    const row = rows.find(button => Number(button.closest('li')?.dataset.member) >= (index ?? 0)) ?? rows.at(-1);
    const field = index == null && panel.querySelector<HTMLInputElement>('input:enabled');
    const element = field || row || header.current?.querySelector<HTMLButtonElement>('button:enabled');
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: 'nearest' });
  }, [state.focus, list, directory, props.busy, state.saving, loading, saved, state.photo, error]);
  function controls(member: SourceListMember, position: number, label: string) {
    const play = state.canPlayVideo(member.card) ? () => state.playVideo(member) : undefined;
    const cast = state.canCast(member.card) ? () => state.castFrom(member) : undefined;
    if (!play && !cast && !member.canMove && !member.canRemove) return null;
    const before = list?.entries[position - 1], after = list?.entries[position + 1];
    return <ListItemTools title={label} disabled={disabled} play={play}
      cast={cast} move={member.canMove ? {
      up: before && (() => state.move(member, before.index)), down: after && (() => state.move(member, after.index)),
    } : undefined} remove={member.canRemove ? { label: state.removeLabel, run: () => state.confirm(member) } : undefined}>
      {member.canMove && reorder.handle(member.index, to => state.move(member, to), t('catalog:moveItem'))}
    </ListItemTools>;
  }
  const subtitle = [account.slot.serverName, account.slot.username].filter(Boolean).join(' · ');
  return <Modal title={state.title} navigation={{ icon: 'back', subtitle, ref: header, disabled: state.saving,
    actions: (state.openSettings || state.openDeletion) && <>
      {state.openSettings && <IconButton icon="settings" label={t('catalog:playlistSettings')}
        disabled={disabled} onClick={state.openSettings} />}
      {state.openDeletion && <IconButton icon="trash" label={state.deleteLabel} disabled={disabled} onClick={state.openDeletion} />}
    </> }}
    className={route.id ? 'media-list media-list-detail' : 'media-list'} onCancel={state.back}
    dismissOnBackdrop={!state.saving && (!!saved || !state.showForm || !state.name.trim())}>
    <div ref={root}>
      {state.casting && <Modal title={t('library:cast')} navigation={{ icon: 'back' }} dismissOnBackdrop
        onCancel={state.back} className="playback-devices">
        <DevicePanel controller={props.devices} movie={state.casting} server={subtitle} tracks={{}} resume={0} />
      </Modal>}
      {state.feed && state.photo && <PhotoLightbox feed={state.feed} first={state.photo} close={(key, index) => {
        state.closePhoto(key); restoreThumbnail(root.current, key, index);
      }} />}
      {saved ? <EmptyState icon="check" title={state.savedLabel} hint={saved.title || route.title}>
        <button className="primary" type="button" autoFocus onClick={state.back}>{t('common:done')}</button>
      </EmptyState> : <>
        {route.itemIds && <>
          <p className="playlist-selection" dir="auto" title={route.title}>{route.title}</p>
          {state.showForm ? <ListCreationForm label={state.nameLabel} action={t('catalog:playlistAddNew')} metadataToggle={state.metadataToggle}
            name={state.name} rename={state.rename} create={state.create} disabled={disabled} busy={state.saving} autoFocus={state.creating} />
            : !!directory?.entries.length && <div className="list-shortcut">
              <ListOption ref={createTrigger} icon="plus" label={state.createLabel} onClick={state.beginCreate} disabled={disabled} />
            </div>}
        </>}
        {!!directory?.entries.length && <ul aria-label={route.itemIds ? t(state.collection ? 'catalog:chooseCollection' : 'catalog:chooseList') : undefined} onKeyDown={moveMenuFocus}>
          {directory.entries.map((card, index) => <li key={card.id} data-member={index}>
            <ListOption icon={state.collection ? 'layers' : 'list-tree'} action={route.itemIds ? 'plus' : 'chevron-right'} label={card.title}
              disabled={state.selectDisabled} onClick={() => state.choose(card)} />
          </li>)}
        </ul>}
        {!route.itemIds && directory && !directory.entries.length && !directory.next &&
          (state.collection ? <EmptyState icon="layers" title={t('catalog:noCollections')} />
            : <CatalogEmptyState tab="playlists" canEdit={account.model.playlists} />)}
        {list && <>
          {state.settingsSaved && <p role="status">{t('catalog:playlistUpdated')}</p>}
          {list.overview && <p dir="auto">{list.overview}</p>}
          {list.kind === 'playlist' && !list.editable && <p>{t('catalog:readOnlyList')}</p>}
          {state.startMix && <div className="list-shortcut">
            <ListOption icon="music" label={t(mixing ? 'common:cancel' : 'library:instantMix')}
              disabled={!mixing && disabled} onClick={mixing ? state.cancelMix : state.startMix} />
          </div>}
          {state.mixNotice && <p role="status">{t(state.mixNotice)}</p>}
          {list.total != null && list.total > 0 && <p>{catalogCount(list.entries.length, t, list.total)}</p>}
          <ol className="list-rows" onKeyDown={moveMenuFocus}>{list.entries.map((member, position) => {
            const { card, index } = member, { heading, text, code, name, info, note } = listMemberCaption(member, t);
            return <li key={JSON.stringify([index, member.entryId, card.id])} data-member={index} {...reorder.row(index)}>
              <button className="member" data-slide={card.kind === 'photo' ? index : undefined} disabled={state.selectDisabled || state.unavailable(card)} onClick={() => state.activate(member)}>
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
          {!list.entries.length && !list.next && <EmptyState icon={state.collection ? 'layers' : 'list-tree'} title={state.emptyLabel} />}
        </>}
        {state.saving && !loading && <p role="status">{t('library:loading')}</p>}
        {problem && <p role="alert">{problem}</p>}
        <PageFooter ref={action} more={state.next != null} loading={loading && !mixing} disabled={props.busy || state.saving || mixing}
          error={error && t(error)} retryLabel={state.retryPage ? undefined : t('catalog:refresh')}
          load={() => page(state.more)} retry={() => {
            if (state.retryPage) page(state.retry);
            else { intent.current = 'reload'; state.retry(); }
          }} />
      </>}
    </div>
    {state.editor && <PlaylistSettings {...state.editor} />}
    {state.duplicate && <Confirmation title={state.duplicateLabel} onCancel={state.back} busy={state.saving}
      action={{ label: t('catalog:addAgain'), run: () => state.resolveDuplicates('keep') }}
      alternative={{ label: t('catalog:skipDuplicates'), run: () => state.resolveDuplicates('skip') }}>
      <p><bdi>{state.duplicate.title}</bdi></p>
      <p dir="auto">{route.title}</p>
      <p dir="auto">{subtitle}</p>
    </Confirmation>}
    {state.deletion && <Confirmation title={state.deleteLabel} onCancel={state.back} busy={state.saving}
      action={{ label: t('common:delete'), danger: true, run: state.confirmDeletion }}>
      <p><bdi>{state.deletion.title}</bdi></p>
      <p dir="auto">{subtitle}</p>
      <p>{state.deleteHint}</p>
      {state.deletion.paths?.map((path, index) => <p key={index} dir="auto">{path}</p>)}
    </Confirmation>}
    {removing && <Confirmation title={state.removeLabel} onCancel={state.back}
      action={{ label: t('catalog:playlistRemove'), danger: true, run: state.remove }}>
      <p dir="auto">{mediaHeading(removing.card).text}</p><p>{state.confirmRemoval}</p>
    </Confirmation>}
  </Modal>;
}
