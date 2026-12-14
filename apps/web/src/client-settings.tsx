import { displayMenus } from '@mediamanager/app-state/home-editor';
import type { LibraryHome } from '@mediamanager/app-state/home';
import { newLibraryId } from '@mediamanager/app-state/library';
import { usePreference, type useLocalePreferences } from '@mediamanager/app-state/preferences';
import { parseQualityDefaults, qualitySettings, type QualityDefaults } from '@mediamanager/app-state/quality-preferences';
import { useSearchScope, type SearchGroup } from '@mediamanager/app-state/search-scope';
import { searchChoices } from './search-sources';
import { useVideoPreferences } from '@mediamanager/app-state/video';
import type { IconName } from '@mediamanager/design-tokens';
import {
  supportedCollatorCatalog, supportedLocaleCatalog, supportedTrackLanguageCatalog,
  type HourCyclePreference, type MessageKey,
} from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from './icon';
import type { LibraryPlaybackBackend } from './library-movie-player';
import type {
  ConnectionSlot, openLibrarySource, RegisteredSourcePluginInfo, WatchSyncDestination,
} from './library-source';
import { Modal } from './modal';
import { ChoiceMenu, MultiChoiceMenu, SettingSwitch } from './selection-controls';
import { useShellActions } from './shell-bar';
import './client-settings.css';

type Source = ReturnType<typeof openLibrarySource>;
type LibraryMessage = Extract<MessageKey, `library:${string}`>;
export type SettingsTabId = 'sources' | 'display' | 'i18n' | 'quality';

export function ClientSettingsModal({
  source,
  home,
  localePrefs,
  slots,
  plugins,
  watchDestinations,
  activeSlotId,
  preferredSlotId,
  mergedMode,
  unavailable,
  profile,
  groupSlots,
  busy,
  error,
  addingSource,
  connectForm,
  playback,
  initialTab = 'sources',
  onClose,
  onStartAddSource,
  onSignOut,
  onChangeScope,
  onOpenSyncPlay,
  onPreferSlot,
  onReauthenticate,
  onSetWatchDestinations,
  onReorderSlot,
  onManageServer,
  onRemoveSlot,
  onTogglePlugin,
}: {
  readonly source: Source;
  readonly home: LibraryHome;
  readonly localePrefs: ReturnType<typeof useLocalePreferences>;
  readonly slots: readonly ConnectionSlot[];
  readonly plugins: readonly RegisteredSourcePluginInfo[];
  readonly watchDestinations: readonly WatchSyncDestination[];
  readonly activeSlotId?: string;
  readonly preferredSlotId?: string;
  readonly mergedMode: boolean;
  readonly unavailable: readonly string[];
  readonly profile: ReturnType<typeof import('@mediamanager/app-state/profile-lock').useProfileLock>;
  readonly groupSlots: readonly ConnectionSlot[];
  readonly busy: boolean;
  readonly error?: LibraryMessage;
  readonly addingSource: boolean;
  readonly connectForm: ReactNode;
  readonly playback?: LibraryPlaybackBackend;
  readonly initialTab?: SettingsTabId;
  onClose(): void;
  onStartAddSource(): void;
  onSignOut(): void;
  onChangeScope(nextScope: string): void;
  onOpenSyncPlay(slotId: string): void;
  onPreferSlot(slotId: string): void;
  onReauthenticate(slot: ConnectionSlot): void;
  onSetWatchDestinations(next: readonly WatchSyncDestination[]): void;
  onReorderSlot(slotId: string, delta: -1 | 1): void;
  onManageServer(slotId: string): void;
  onRemoveSlot(slotId: string): void;
  onTogglePlugin(pluginId: string, enabled: boolean): void;
}) {
  const t = useMessages();
  const shell = useShellActions();
  const [tab, setTab] = useState<SettingsTabId>(initialTab);
  useEffect(() => {
    if (addingSource) setTab('sources');
  }, [addingSource]);
  const settingsTheme = usePreference(source, 'settings_theme', 'dark');
  const hero = usePreference(source, 'hero_enabled', 'false');
  const videoPrefs = useVideoPreferences(source, false);
  const searchScope = useSearchScope(source, slots, true, tab === 'sources', shell.workspaces);
  const [groupDraft, setGroupDraft] = useState<SearchGroup>();
  const [groupBusy, setGroupBusy] = useState(false);
  const [wsBusy, setWsBusy] = useState(false);
  const [groupError, setGroupError] = useState(false), [workspaceError, setWorkspaceError] = useState(false);
  const [trackSyncNotice, setTrackSyncNotice] = useState('');
  const [trackSyncBusy, setTrackSyncBusy] = useState(false);

  const personal = slots.filter(slot => slot.playable && !slot.isApiKeyAdmin);
  const hasMultipleSlots = personal.length > 1;
  const adminSlots = slots.filter(slot => !unavailable.includes(slot.slotId) && slot.capabilities.includes('declarativeAdmin'));
  const preferredAccount = home.accounts.find(acc => acc.slot.slotId === preferredSlotId) ?? home.accounts[0];

  const tabs: readonly { id: SettingsTabId; label: string; headTitle: string; icon: IconName }[] = [
    { id: 'sources', label: t('home:sourcesAndPlugins'), headTitle: t('home:sourcesAndPlugins'), icon: 'layers' },
    { id: 'display', label: t('home:display'), headTitle: t('home:display'), icon: 'sliders' },
    { id: 'i18n', label: t('home:languageAndRegion'), headTitle: t('home:languageAndRegion'), icon: 'globe' },
    { id: 'quality', label: t('library:qualityDefaults'), headTitle: t('home:networkAndQuality'), icon: 'quality' },
  ];
  const activeTabObj = tabs.find(item => item.id === tab) ?? tabs[0]!;

  async function syncTrackDefaultsToPreferredServer() {
    if (!preferredAccount || trackSyncBusy) return;
    setTrackSyncBusy(true);
    setTrackSyncNotice('');
    try {
      const audioLang = localePrefs.values.audioLanguage === 'original' ? ''
        : localePrefs.values.audioLanguage === 'follow-ui' ? localePrefs.values.uiLocale : localePrefs.values.audioLanguage;
      const subLang = localePrefs.values.subtitleLanguage === 'off' ? ''
        : localePrefs.values.subtitleLanguage === 'follow-ui' ? localePrefs.values.uiLocale : localePrefs.values.subtitleLanguage;
      const updated = await source.home.updatePresentation(preferredAccount.slot.slotId, preferredAccount.model.revision, {
        settings: {
          ...(audioLang && audioLang !== 'system' ? { audioLanguage: audioLang } : {}),
          ...(subLang && subLang !== 'system' ? { subtitleLanguage: subLang } : {}),
          subtitleMode: localePrefs.values.subtitleMode as 'Default' | 'Always' | 'OnlyForced' | 'None' | 'Smart',
        },
      });
      home.replace(preferredAccount.slot.slotId, updated);
      setTrackSyncNotice(t('home:syncTracksSaved', { name: preferredAccount.slot.serverName }));
    } catch {
      setTrackSyncNotice(t('library:requestError'));
    } finally {
      setTrackSyncBusy(false);
    }
  }

  const groupChoices = searchChoices(searchScope, t('catalog:localFiles'));

  return (
    <Modal
      title={t('library:sources')}
      hideTitle
      polarity={settingsTheme.value === 'light' ? 'light' : 'dark'}
      className="profile-modal mm-settings-modal"
      onCancel={() => { if (!busy) onClose(); }}
    >
      <div className="mm-settings-sheet">
        <nav className="mm-settings-sidebar" aria-label={t('home:settings')}>
          <div className="mm-settings-sidebar-title">{t('home:settings')}</div>
          {tabs.map(item => (
            <button
              key={item.id}
              type="button"
              className="mm-settings-tab"
              aria-current={tab === item.id ? 'page' : undefined}
              onClick={() => setTab(item.id)}
            >
              <Icon name={item.icon} size={17} />
              <span>{item.label}</span>
            </button>
          ))}
          {(adminSlots.length === 1 || slots.length > 0) && (
            <div className="mm-settings-sidebar-foot">
              {adminSlots.length === 1 && (
                <button
                  type="button"
                  className="mm-settings-tab"
                  disabled={busy}
                  onClick={() => onManageServer(adminSlots[0]!.slotId)}
                >
                  <Icon name="server" size={17} />
                  <span>{t('admin:title')}</span>
                </button>
              )}
              {slots.length > 0 && (
                <button
                  type="button"
                  className="mm-settings-tab"
                  disabled={busy}
                  onClick={onSignOut}
                >
                  <Icon name="user" size={17} />
                  <span>{t('library:signOut')}</span>
                </button>
              )}
            </div>
          )}
        </nav>

        <div className="mm-settings-pane">
          <header className="mm-settings-head">
            <h3>{activeTabObj.headTitle}</h3>
            <button
              type="button"
              className="mm-pill-btn mm-pill-btn--icon"
              disabled={busy}
              aria-label={t('common:close')}
              title={t('common:close')}
              onClick={onClose}
            >
              <Icon name="close" size={18} />
            </button>
          </header>

          <div className="mm-settings-body">
            {tab === 'sources' && <>
              <section className="mm-settings-card" aria-label={t('library:sources')}>
                <div className="mm-settings-card-head">
                  <h4>{t('library:sources')}</h4>
                  <div className="mm-source-actions">
                    <button type="button" className="primary" disabled={busy} onClick={onStartAddSource}>
                      <Icon name="plus" size={16} />{t('library:addSource')}
                    </button>
                  </div>
                </div>

                {hasMultipleSlots && (
                  <ChoiceMenu<string>
                    label={t('library:activeSource')}
                    value={mergedMode ? '__merged__' : (activeSlotId ?? '__merged__')}
                    disabled={busy}
                    choices={[
                      { value: '__merged__', label: t('library:allSources') },
                      ...slots.filter(slot => slot.playable).map(slot => ({ value: slot.slotId, label: slot.serverName })),
                    ]}
                    onChange={onChangeScope}
                  />
                )}

                {addingSource && connectForm}

                {groupSlots.length > 0 && (
                  <div className="mm-source-actions">
                    {groupSlots.map(slot => (
                      <button
                        key={slot.slotId}
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => onOpenSyncPlay(slot.slotId)}
                      >
                        <Icon name="people" size={16} />
                        {t('library:syncPlay')}
                        {groupSlots.length > 1 && ' · ' + [slot.serverName, slot.username].filter(Boolean).join(' · ')}
                      </button>
                    ))}
                  </div>
                )}

                <ol className="sources-list mm-source-list">
                  {slots.map((slot, index) => {
                    const watchDestination = watchDestinations.find(choice => choice.originSlotId === slot.slotId);
                    return (
                      <li key={slot.slotId} className="mm-source-item">
                        <div className="source-meta mm-source-meta">
                          <span className="source-rank mm-source-rank">#{index + 1}</span>
                          <span dir="auto">{slot.serverName}</span>
                          {slot.username && <span dir="auto" className="mm-settings-note">· {slot.username}</span>}
                          {!slot.playable && (
                            <span className="source-badge mm-source-badge">
                              {slot.isApiKeyAdmin ? t('home:admin') : t('library:metadataOnlyBadge')}
                            </span>
                          )}
                          {slot.playable && preferredSlotId === slot.slotId && (
                            <span className="source-badge mm-source-badge">{t('home:preferred')}</span>
                          )}
                        </div>
                        <div className="source-actions mm-source-actions">
                          {slot.playable && preferredSlotId !== slot.slotId && (
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy || unavailable.includes(slot.slotId)}
                              onClick={() => onPreferSlot(slot.slotId)}
                            >
                              {t('home:setPreferred')}
                            </button>
                          )}
                          {slot.capabilities.includes('profileLock') && (!unavailable.includes(slot.slotId) || profile.isLocked(slot.slotId)) &&
                            <button type="button" className="secondary" disabled={busy} onClick={() => profile.open(slot)}>
                              {t(profile.isLocked(slot.slotId) ? 'library:unlockProfile' : profile.enabled(slot.slotId)
                                ? 'library:disableProfileLock' : 'library:enableProfileLock')}
                            </button>}
                          {!profile.isLocked(slot.slotId) && <button type="button" className="secondary" disabled={busy} onClick={() => onReauthenticate(slot)}>
                            {t('home:reconnect')}
                          </button>}
                          {watchDestination && (
                            <ChoiceMenu<string>
                              label={t('library:watchSyncOrigin', { name: slot.serverName + (slot.username ? ` (${slot.username})` : '') })}
                              value={watchDestination.targetSlotId ?? ''}
                              disabled={busy}
                              choices={[
                                { value: '', label: t('common:off') },
                                ...watchDestination.candidates.map(candidate => ({ value: candidate.slotId, label: candidate.label })),
                              ]}
                              onChange={target => {
                                void source.call('setWatchSyncDestination', slot.slotId, target || null)
                                  .then(onSetWatchDestinations)
                                  .catch(() => undefined);
                              }}
                            />
                          )}
                          {slots.length > 1 && <>
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy || index === 0}
                              onClick={() => onReorderSlot(slot.slotId, -1)}
                            >
                              {t('library:moveUp')}
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy || index === slots.length - 1}
                              onClick={() => onReorderSlot(slot.slotId, 1)}
                            >
                              {t('library:moveDown')}
                            </button>
                          </>}
                          {!unavailable.includes(slot.slotId) && slot.capabilities.includes('declarativeAdmin') && (
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => onManageServer(slot.slotId)}
                            >
                              {t('home:manage')}
                            </button>
                          )}
                          <button
                            type="button"
                            className="secondary"
                            disabled={busy}
                            onClick={() => onRemoveSlot(slot.slotId)}
                          >
                            {t('library:removeSource')}
                          </button>
                        </div>
                        {!profile.isLocked(slot.slotId) && (!playback || playback.supportsMatroskaWindows) && slot.capabilities.includes('externalMatroskaProxy') && (
                          <ProfileProxySettings source={source} slotId={slot.slotId} busy={busy} />
                        )}
                        {slot.playable && slot.capabilities.includes('approveDeviceSignIn') && (
                          <ApproveDeviceCode busy={busy} approve={code => source.call('approveDeviceSignIn', slot.slotId, code)} />
                        )}
                      </li>
                    );
                  })}
                </ol>
              </section>

              {(groupChoices.length > 1 || searchScope.custom.length > 0 || searchScope.failed) && (
                <section className="mm-settings-card" aria-label={t('home:aggregationGroups')}>
                  {(groupError || searchScope.failed) && <p role="alert">{t('common:preferenceError')}
                    {searchScope.failed && <button type="button" className="secondary" onClick={() => void searchScope.reload()}>{t('common:retry')}</button>}
                  </p>}
                  <div className="mm-settings-card-head">
                    <h4>{t('home:aggregationGroups')}</h4>
                    {!groupDraft && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={groupBusy}
                        onClick={() => setGroupDraft({ id: 'group-' + newLibraryId(), name: '', members: [] })}
                      >
                        <Icon name="plus" size={16} />{t('catalog:createGroup')}
                      </button>
                    )}
                  </div>
                  {groupDraft ? (
                    <form
                      className="search-group-editor"
                      onSubmit={event => {
                        event.preventDefault();
                        setGroupBusy(true);
                        setGroupError(false);
                        void searchScope.save(groupDraft)
                          .then(() => setGroupDraft(undefined))
                          .catch(() => setGroupError(true))
                          .finally(() => setGroupBusy(false));
                      }}
                    >
                      <label>
                        {t('library:groupName')}
                        <input
                          maxLength={100}
                          value={groupDraft.name}
                          onChange={event => setGroupDraft({ ...groupDraft, name: event.currentTarget.value })}
                        />
                      </label>
                      <MultiChoiceMenu
                        label={t('library:sources')}
                        choices={groupChoices}
                        value={groupDraft.members}
                        onChange={members => setGroupDraft({ ...groupDraft, members: [...members] })}
                      />
                      <div className="mm-source-actions">
                        <button className="primary" disabled={groupBusy || !groupDraft.name.trim() || !groupDraft.members.length}>
                          {t('home:save')}
                        </button>
                        <button type="button" className="secondary" disabled={groupBusy} onClick={() => setGroupDraft(undefined)}>
                          {t('common:cancel')}
                        </button>
                      </div>
                    </form>
                  ) : (
                    searchScope.custom.length > 0 && (
                      <div className="mm-source-actions">
                        {searchScope.custom.map(group => (
                          <div key={group.id} className="mm-source-actions">
                            <button
                              type="button"
                              className="secondary"
                              disabled={groupBusy}
                              onClick={() => setGroupDraft({
                                ...group,
                                members: group.members.filter(id => groupChoices.some(choice => choice.value === id)),
                              })}
                            >
                              <bdi>{group.name}</bdi>
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              disabled={groupBusy}
                              onClick={() => {
                                setGroupBusy(true);
                                setGroupError(false);
                                void searchScope.remove(group.id).catch(() => setGroupError(true)).finally(() => setGroupBusy(false));
                              }}
                            >
                              {t('catalog:removeGroup')}
                            </button>
                          </div>
                        ))}
                      </div>
                    )
                  )}
                </section>
              )}

              {(plugins.length > 0 || (shell.workspaces?.length ?? 0) > 0) && (
                <section className="mm-settings-card" aria-label={t('library:installedPlugins')}>
                  <h4>{t('library:installedPlugins')}</h4>
                  {workspaceError && <p role="alert">{t('common:preferenceError')}</p>}
                  <div className="sources-list">
                    {plugins.map(plugin => (
                      <SettingSwitch
                        key={plugin.id}
                        label={plugin.playable ? plugin.name : `${plugin.name} · ${t('library:metadataOnlyBadge')}`}
                        checked={plugin.enabled}
                        disabled={busy}
                        onChange={next => onTogglePlugin(plugin.id, next)}
                      />
                    ))}
                    {shell.onToggleWorkspacePlugin && shell.workspaces?.map(ws => (
                      <SettingSwitch
                        key={ws.id}
                        label={ws.name}
                        checked={ws.enabled}
                        disabled={busy || wsBusy}
                        onChange={next => {
                          setWsBusy(true);
                          setWorkspaceError(false);
                          void shell.onToggleWorkspacePlugin!(ws.id, next).catch(() => setWorkspaceError(true)).finally(() => setWsBusy(false));
                        }}
                      />
                    ))}
                  </div>
                </section>
              )}
            </>}

            {tab === 'display' && (
              <section className="mm-settings-card" aria-label={t('home:display')}>
                <h4>{t('home:display')}</h4>
                <SettingSwitch
                  label={t('home:hero')}
                  checked={hero.value === 'true'}
                  onChange={next => hero.update(next ? 'true' : 'false')}
                />
                <SettingSwitch
                  label={t('library:poster')}
                  checked={videoPrefs.poster.value === 'true'}
                  onChange={next => videoPrefs.poster.update(next ? 'true' : 'false')}
                />
                <SettingSwitch
                  label={t('library:showFinish')}
                  checked={videoPrefs.showFinish.value === 'true'}
                  onChange={next => videoPrefs.showFinish.update(next ? 'true' : 'false')}
                />
                <SettingSwitch
                  label={t('library:showMedia')}
                  checked={videoPrefs.showMedia.value === 'true'}
                  onChange={next => videoPrefs.showMedia.update(next ? 'true' : 'false')}
                />
                <SettingSwitch
                  label={t('home:spoilerBlur')}
                  description={t('home:spoilerBlurHint')}
                  checked={videoPrefs.spoilerBlur.value === 'true'}
                  onChange={next => videoPrefs.spoilerBlur.update(next ? 'true' : 'false')}
                />
                <SettingSwitch
                  label={t('library:cinema')}
                  checked={videoPrefs.cinema.value === 'true'}
                  onChange={next => videoPrefs.cinema.update(next ? 'true' : 'false')}
                />
                <SettingSwitch
                  label={t('home:settingsLight')}
                  checked={settingsTheme.value === 'light'}
                  onChange={next => settingsTheme.update(next ? 'light' : 'dark')}
                />
                {(hero.failed || settingsTheme.failed || videoPrefs.poster.failed || videoPrefs.showFinish.failed
                  || videoPrefs.showMedia.failed || videoPrefs.spoilerBlur.failed || videoPrefs.cinema.failed) && (
                  <p role="alert">{t('common:preferenceError')}</p>
                )}
              </section>
            )}

            {tab === 'i18n' && (
              <section className="mm-settings-card" aria-label={t('home:languageAndRegion')}>
                <div className="mm-i18n-dimension">
                  <ChoiceMenu<string>
                    label={t('home:uiLanguage')}
                    value={localePrefs.uiLocale.value}
                    choices={[
                      { value: 'system', label: t('common:automatic') },
                      ...supportedLocaleCatalog,
                    ]}
                    onChange={value => localePrefs.uiLocale.update(value)}
                  />
                  <p className="mm-settings-note">{t('home:uiLanguageHint')}</p>
                </div>

                <div className="mm-i18n-dimension">
                  <div className="mm-settings-grid-2">
                    <ChoiceMenu<string>
                      label={t('home:formatLocale')}
                      value={localePrefs.formatLocale.value}
                      choices={[
                        { value: 'follow-ui', label: t('home:uiLanguage') },
                        ...supportedLocaleCatalog,
                      ]}
                      onChange={value => localePrefs.formatLocale.update(value)}
                    />
                    <ChoiceMenu<HourCyclePreference>
                      label={t('home:hourCycle')}
                      value={localePrefs.hourCycle.value}
                      choices={[
                        { value: 'auto', label: t('home:hourAuto') },
                        { value: 'h23', label: t('home:hour24') },
                        { value: 'h12', label: t('home:hour12') },
                      ]}
                      onChange={value => localePrefs.hourCycle.update(value)}
                    />
                  </div>
                  <p className="mm-settings-note">{t('home:formatLocaleHint')}</p>
                </div>

                <div className="mm-i18n-dimension">
                  <ChoiceMenu<string>
                    label={t('home:metadataLocale')}
                    value={localePrefs.metadataLocale.value}
                    choices={[
                      { value: 'follow-ui', label: t('home:uiLanguage') },
                      ...supportedLocaleCatalog,
                    ]}
                    onChange={value => localePrefs.metadataLocale.update(value)}
                  />
                  <p className="mm-settings-note">{t('home:metadataLocaleHint')}</p>
                </div>

                <div className="mm-i18n-dimension">
                  <strong>{t('home:trackPreferences')}</strong>
                  <div className="mm-settings-grid-2">
                    <ChoiceMenu<string>
                      label={t('home:audioPreference')}
                      value={localePrefs.audioLanguage.value}
                      choices={[
                        { value: 'original', label: t('library:tierOriginal') },
                        { value: 'follow-ui', label: t('home:uiLanguage') },
                        ...supportedTrackLanguageCatalog,
                      ]}
                      onChange={value => localePrefs.audioLanguage.update(value)}
                    />
                    <ChoiceMenu<string>
                      label={t('home:subtitlePreference')}
                      value={localePrefs.subtitleLanguage.value}
                      choices={[
                        { value: 'follow-ui', label: t('home:uiLanguage') },
                        { value: 'off', label: t('common:off') },
                        ...supportedTrackLanguageCatalog,
                      ]}
                      onChange={value => localePrefs.subtitleLanguage.update(value)}
                    />
                  </div>
                  <ChoiceMenu<string>
                    label={t('catalog:subtitleMode')}
                    value={localePrefs.subtitleMode.value}
                    choices={displayMenus.subtitleMode.map(mode => ({
                      value: mode,
                      label: t(`catalog:${mode}` as const),
                    }))}
                    onChange={value => localePrefs.subtitleMode.update(value as typeof localePrefs.subtitleMode.value)}
                  />
                  {preferredAccount && (
                    <div className="mm-source-actions">
                      <button
                        type="button"
                        className="secondary"
                        disabled={trackSyncBusy}
                        onClick={() => void syncTrackDefaultsToPreferredServer()}
                      >
                        <Icon name="server" size={16} />
                        {t('home:syncTracksToServer')} ({preferredAccount.slot.serverName})
                      </button>
                      {trackSyncNotice && <span role="status" className="mm-settings-note">{trackSyncNotice}</span>}
                    </div>
                  )}
                </div>

                <div className="mm-i18n-dimension">
                  <div className="mm-settings-grid-2">
                    <ChoiceMenu<string>
                      label={t('home:collatorLocale')}
                      value={localePrefs.collatorLocale.value}
                      choices={[
                        { value: 'follow-ui', label: t('home:uiLanguage') },
                        ...supportedCollatorCatalog,
                      ]}
                      onChange={value => localePrefs.collatorLocale.update(value)}
                    />
                    <ChoiceMenu<typeof localePrefs.cjkGlyphVariant.value>
                      label={t('home:cjkGlyphs')}
                      value={localePrefs.cjkGlyphVariant.value}
                      choices={[
                        { value: 'auto', label: t('home:cjkAuto') },
                        { value: 'zh-CN', label: t('home:cjkSc') },
                        { value: 'zh-TW', label: t('home:cjkTcTw') },
                        { value: 'zh-HK', label: t('home:cjkTcHk') },
                        { value: 'ja-JP', label: t('home:cjkJp') },
                        { value: 'ko-KR', label: t('home:cjkKr') },
                      ]}
                      onChange={value => localePrefs.cjkGlyphVariant.update(value)}
                    />
                  </div>
                  <p className="mm-settings-note">{t('home:cjkGlyphsHint')}</p>
                </div>

                {localePrefs.failed && <p role="alert">{t('common:preferenceError')}</p>}
              </section>
            )}

            {tab === 'quality' && <QualitySettingsPanel source={source} />}

            {error && <p role="alert" className="error">{t(error)}</p>}
          </div>
        </div>
      </div>
    </Modal>
  );
}

function QualitySettingsPanel({ source }: { readonly source: Source }) {
  const t = useMessages();
  const [values, setValues] = useState<QualityDefaults>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);

  async function update(next?: QualityDefaults) {
    if (pending) return;
    setPending(true);
    setError(false);
    try {
      setValues(await (next ? source.call('setQualityDefaults', next) : source.call('qualityDefaults')));
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }

  useEffect(() => {
    void update();
  }, []);

  const networkField = qualitySettings.find(field => field.key === 'network')!;
  const standardFields = qualitySettings.filter(field => field.key === 'standardVideo' || field.key === 'standardMusic');
  const meteredFields = qualitySettings.filter(field => field.key === 'meteredVideo' || field.key === 'meteredMusic');

  return (
    <section className="mm-settings-card" aria-label={t('library:qualityDefaults')}>
      <p className="mm-settings-note">{t('library:qualityDefaultsNote')}</p>
      {values && <>
        <ChoiceMenu<string>
          label={t(networkField.labelKey)}
          value={values.network}
          choices={networkField.choices.map(choice => ({ value: choice.value, label: t(choice.labelKey) }))}
          disabled={pending}
          onChange={value => void update(parseQualityDefaults({ ...values, network: value }))}
        />
        <div className="mm-settings-grid-2">
          <div className="mm-settings-subcard">
            <strong>{t('library:networkStandard')}</strong>
            {standardFields.map(field => (
              <ChoiceMenu<string>
                key={field.key}
                label={t(field.labelKey)}
                value={values[field.key]}
                choices={field.choices.map(choice => ({ value: choice.value, label: t(choice.labelKey) }))}
                disabled={pending}
                onChange={value => void update(parseQualityDefaults({ ...values, [field.key]: value }))}
              />
            ))}
          </div>
          <div className="mm-settings-subcard">
            <strong>{t('library:networkMetered')}</strong>
            {meteredFields.map(field => (
              <ChoiceMenu<string>
                key={field.key}
                label={t(field.labelKey)}
                value={values[field.key]}
                choices={field.choices.map(choice => ({ value: choice.value, label: t(choice.labelKey) }))}
                disabled={pending}
                onChange={value => void update(parseQualityDefaults({ ...values, [field.key]: value }))}
              />
            ))}
          </div>
        </div>
      </>}
      {error && <p role="alert">{t('library:qualityError')}</p>}
    </section>
  );
}

function ProfileProxySettings({ source, slotId, busy }: { source: Source; slotId: string; busy: boolean }) {
  const t = useMessages();
  const [approved, setApproved] = useState<string | null>();
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<LibraryMessage>();
  async function settings(value?: string | null) {
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      const base = await source.call('matroskaProxyBase', slotId, value);
      setApproved(base);
      setDraft(base ?? '');
    } catch (reason) {
      setError(reason instanceof Error && reason.message === 'address'
        ? 'library:webMkvProxyAddressError' : 'library:webMkvProxyAccessError');
    } finally {
      setPending(false);
    }
  }
  return (
    <details onToggle={event => { if (event.currentTarget.open) void settings(); }}>
      <summary>{t('library:webMkvProxy')}</summary>
      <form className="server-login" onSubmit={event => { event.preventDefault(); void settings(draft.trim()); }}>
        <label>
          {t('library:webMkvProxyOperatorUrl')}
          <input
            type="url"
            required
            disabled={busy || pending}
            value={draft}
            onChange={event => setDraft(event.currentTarget.value)}
          />
        </label>
        <div className="mm-source-actions">
          <button
            className="secondary"
            disabled={busy || pending || approved === undefined || !draft.trim() || draft.trim() === approved}
          >
            {t(approved ? 'library:webMkvProxySave' : 'library:webMkvProxyEnable')}
          </button>
          {approved && (
            <button
              className="secondary"
              type="button"
              disabled={busy || pending}
              onClick={() => void settings(null)}
            >
              {t('library:webMkvProxyDisable')}
            </button>
          )}
        </div>
        {error && <p role="alert">{t(error)}</p>}
      </form>
    </details>
  );
}

function ApproveDeviceCode({ busy, approve }: { busy: boolean; approve(code: string): Promise<void> }) {
  const t = useMessages();
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<LibraryMessage>();
  return (
    <details>
      <summary>{t('library:approveDeviceSignIn')}</summary>
      <form
        className="server-login"
        onSubmit={event => {
          event.preventDefault();
          if (busy || pending) return;
          setPending(true);
          setResult(undefined);
          void approve(code).then(() => {
            setResult('library:deviceSignInApproved');
            setCode('');
          }, reason => {
            setResult(reason instanceof Error && reason.message === 'invalid-device-code'
              ? 'library:deviceSignInInvalid' : 'library:requestError');
          }).finally(() => setPending(false));
        }}
      >
        <label>
          {t('library:deviceSignInCode')}
          <input
            value={code}
            required
            pattern="[0-9]{6}"
            maxLength={6}
            inputMode="numeric"
            autoComplete="one-time-code"
            disabled={pending}
            onChange={event => { setCode(event.target.value); setResult(undefined); }}
          />
        </label>
        <button type="submit" className="primary" disabled={busy || pending}>{t('library:approveDeviceSignIn')}</button>
        {result && <p role={result === 'library:deviceSignInApproved' ? 'status' : 'alert'}>{t(result)}</p>}
      </form>
    </details>
  );
}
