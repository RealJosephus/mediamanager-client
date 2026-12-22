import { useLayoutEffect, useRef } from 'react';
import { usePlaylistEditor, type PlaylistEditorProps } from '@mediamanager/app-state/playlists';
import { useMessages } from '@mediamanager/i18n/react';
import { CatalogNotice } from './empty-state';
import { Confirmation, Modal } from './modal';
import { ChoiceMenu } from './selection-controls';
import { SettingSwitch } from './setting-switch';

export function PlaylistSettings(props: PlaylistEditorProps) {
  const state = usePlaylistEditor(props), t = useMessages();
  const { settings, confirmation, disabled, busy, failed } = state;
  const reload = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (failed) reload.current?.focus(); }, [failed]);
  return <Modal title={state.title} onCancel={state.back} className="playlist-settings"
    navigation={{ icon: 'back', subtitle: settings?.title, disabled: busy && !!settings,
      actions: settings && <button className="primary" type="button" disabled={!state.valid} onClick={state.save}>{t('home:save')}</button> }}
    dismissOnBackdrop={!busy && !state.dirty}>
    <div className="playlist-editor">
      {busy && <p role="status">{t('library:loading')}</p>}
      {failed && <CatalogNotice role="alert" message={t(failed)}>
        <button ref={reload} className="secondary" type="button" onClick={state.retry}>{t('catalog:refresh')}</button>
      </CatalogNotice>}
      {settings && <>
        <label className="login-field">{t('catalog:name')}
          <input type="text" dir="auto" value={state.name} autoComplete="off" disabled={disabled}
            onChange={event => state.rename(event.currentTarget.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) state.save();
            }} />
        </label>
        {state.published !== undefined && <SettingSwitch label={t('catalog:playlistPublic')}
          description={t('catalog:playlistVisibilityHint')} checked={state.published} onChange={state.publish} disabled={disabled} />}
        {!!settings.recipients?.length && <section aria-label={t('catalog:playlistAccess')}>
          <h3>{t('catalog:playlistAccess')}</h3>
          <p>{t('catalog:playlistAccessHint')}</p>
          {state.searchable && <label className="login-field">{t('library:search')}
            <input type="search" dir="auto" value={state.query} autoComplete="off" disabled={busy}
              onChange={event => state.search(event.currentTarget.value)} />
          </label>}
          {!state.results.length && <p role="status">{t('home:noResults')}</p>}
          {state.results.map(row => <div key={row.id} className="playlist-recipient" data-changed={row.changed || undefined}>
            <bdi>{row.label}</bdi>
            <ChoiceMenu hideLabel label={row.label} value={row.value} choices={row.choices}
              disabled={disabled} onChange={value => state.update(row.id, value)} />
          </div>)}
        </section>}
      </>}
    </div>
    {confirmation && <Confirmation title={confirmation.title} onCancel={state.back}
      action={{ label: confirmation.label, danger: confirmation.destructive, run: confirmation.accept }}>
      {confirmation.changes.map((line, index) => <p key={index}><bdi>{line}</bdi></p>)}
    </Confirmation>}
  </Modal>;
}
