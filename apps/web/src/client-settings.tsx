import { accountChoices, sourceAlias, sourceLabels } from '@mediamanager/app-state/accounts';
import { displayMenus, trackSettingsForAccount } from '@mediamanager/app-state/home-editor';
import { deviceApprovalLabel } from '@mediamanager/app-state/device-sign-in';
import type { LibraryHome } from '@mediamanager/app-state/home';
import type { PreferenceStore, usePreference, useLocalePreferences } from '@mediamanager/app-state/preferences';
import { parseQualityDefaults, qualitySettings, type QualityDefaults } from '@mediamanager/app-state/quality-preferences';
import { useTransferTest } from '@mediamanager/app-state/transfer-test';
import { useSearchScope, type SearchGroup } from '@mediamanager/app-state/search-scope';
import { newSearchGroup, searchChoices, SearchGroupEditor, SearchGroupList } from './search-sources';
import { DeviceDisplaySwitches } from './home-settings';
import { useDevicePreferences } from './device-preferences';
import { OutboundProxySettings } from './outbound-proxy';
import type { IconName } from '@mediamanager/design-tokens';
import {
  resolveFormatLocale, supportedCollatorCatalog, supportedLocaleCatalog, supportedTrackLanguageCatalog,
  type HourCyclePreference, type MessageKey,
} from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import { SourceSummary } from './source-summary';
import type { LibraryPlaybackBackend } from './library-movie-player';
import type {
  ConnectionSlot, openLibrarySource, RegisteredSourcePluginInfo, WatchSyncDestination,
} from './library-source';
import { Modal } from './modal';
import { AnchoredPopover, ChoiceMenu, moveMenuFocus, SegmentedControl, SettingSwitch } from './selection-controls';
import { useDanmakuPreference } from './danmaku-preference';
import { InstalledPlugins } from './installed-plugins';
import { BrandScopeCapsule, useShellActions, type ScopeCapsuleProps } from './shell-bar';
import './client-settings.css';

type Source = ReturnType<typeof openLibrarySource>;
type LibraryMessage = Extract<MessageKey, `library:${string}`>;
export type SettingsTabId = 'sources' | 'display' | 'i18n' | 'quality';

type RenameSlot = (id: string, alias: string, done: () => void) => void;

function SourceMenu({ slot, label, busy, error, rename, children }: {
  slot: ConnectionSlot; label: string; busy: boolean; error?: LibraryMessage; rename?: RenameSlot; children: ReactNode;
}) {
  const t = useMessages(), trigger = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState<'actions' | 'alias'>();
  const [draft, setDraft] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const alias = sourceAlias(slot);
  const close = () => { setView(undefined); setSubmitted(false); };
  const save = (value: string) => {
    if (busy || !alias.changed(value)) return;
    setSubmitted(true);
    rename?.(slot.slotId, value, close);
  };
  const title = t('library:editAlias');
  return <>
    <IconButton className="mm-source-more" icon="more" aria-disabled={busy} aria-haspopup="dialog" aria-expanded={!!view}
      ref={trigger} label={t('workspace:more') + ' · ' + label} onClick={() => setView('actions')} />
    {view && <AnchoredPopover title={view === 'alias' ? title : label} trigger={trigger} centerCompact
      subtitle={view === 'alias' ? [alias.original, slot.username].filter(Boolean).join(' · ') : undefined}
      headerAction={view === 'alias' && <IconButton icon="close" label={t('common:close')} disabled={busy} onClick={close} />}
      align="end" className="mm-source-menu" onClose={() => { if (!busy) close(); }}>
      {view === 'actions' ? <>
        {rename && <button type="button" className="anchored-popover-item" onClick={() => {
          setDraft(alias.value); setView('alias');
        }}><Icon name="edit" size={17} />{title}</button>}
        <div className="mm-source-commands" onClick={event => {
          if (event.target instanceof Element && event.target.closest('button:enabled')) close();
        }}>{children}</div>
      </> : <form className="mm-alias-editor" onSubmit={event => {
        event.preventDefault();
        save(draft);
      }}>
        <input aria-label={t('library:sourceLabel')} placeholder={alias.original} autoFocus dir="auto" autoComplete="off"
          value={draft} disabled={busy} onFocus={event => event.currentTarget.select()} onChange={event => setDraft(event.target.value)} />
        {submitted && error && <p role="alert">{t(error)}</p>}
        <footer>
          {slot.reportedServerName && <button type="button" disabled={busy}
            onClick={() => save('')}>{t('library:useServerName')}</button>}
          <button type="submit" className="primary" disabled={busy || !alias.changed(draft)}>{t('home:save')}</button>
        </footer>
      </form>}
    </AnchoredPopover>}
  </>;
}

export function ClientSettingsModal({
  theme,
  capsule,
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
  playback,
  initialTab = 'sources',
  onClose,
  onStartAddSource,
  onSignOut,
  onChangeScope,
  onOpenSyncPlay,
  onReceive,
  onPreferSlot,
  onRenameSlot,
  onReauthenticate,
  onSetWatchDestinations,
  onManageServer,
  onManageAccount,
  onRemoveSlot,
  onTogglePlugin,
  onConfigureCatalog,
}: {
  readonly capsule: ScopeCapsuleProps;
  readonly theme: ReturnType<typeof usePreference<'settings_theme'>>;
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
  readonly playback?: LibraryPlaybackBackend;
  readonly initialTab?: SettingsTabId;
  onClose(): void;
  onStartAddSource(): void;
  onSignOut(): void;
  onChangeScope(nextScope: string): void;
  onOpenSyncPlay(slotId: string): void;
  onReceive?(slotId: string): void;
  onPreferSlot(slotId: string): void;
  onRenameSlot: RenameSlot;
  onReauthenticate(slot: ConnectionSlot): void;
  onSetWatchDestinations(next: readonly WatchSyncDestination[]): void;
  onManageServer(slotId: string): void;
  onManageAccount(slotId: string): void;
  onRemoveSlot(slotId: string, discovery: boolean): void;
  onTogglePlugin(pluginId: string, enabled: boolean): void;
  onConfigureCatalog(plugin: RegisteredSourcePluginInfo): void;
}) {
  const t = useMessages();
  const shell = useShellActions();
  const [tab, setTab] = useState<SettingsTabId>(initialTab);
  const [choosing, setChoosing] = useState(false);
  const sectionButton = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [tab]);
  useLayoutEffect(() => {
    const narrow = matchMedia('(max-width: 759px)');
    const resize = () => { if (!narrow.matches) setChoosing(false); };
    narrow.addEventListener('change', resize);
    return () => narrow.removeEventListener('change', resize);
  }, []);
  const commentSettings = useMemo<PreferenceStore>(() => ({
    readPreference: source.readPreference,
    async writePreference(name, value) {
      if (value === 'true') await source.call('selectSingleDanmaku');
      await source.writePreference(name, value);
    },
  }), [source]);
  const danmaku = useDanmakuPreference(commentSettings);
  const { automatic, motion } = useDevicePreferences();
  const searchScope = useSearchScope(source, slots, true, tab === 'sources', shell.workspaces);
  const [groupDraft, setGroupDraft] = useState<SearchGroup>();
  const createGroup = useRef<HTMLButtonElement>(null);
  const [trackSyncNotice, setTrackSyncNotice] = useState('');
  const [trackSyncBusy, setTrackSyncBusy] = useState(false);

  const discoveryIds = new Set(plugins.filter(plugin => plugin.directDiscovery).map(plugin => plugin.id));
  const hasAccounts = slots.some(slot => !discoveryIds.has(slot.pluginId));
  const watchRooms = accountChoices(groupSlots);
  const labels = sourceLabels(slots, resolveFormatLocale(localePrefs.formatLocale.value));
  const catalogs = slots.flatMap((slot, index) => slot.isApiKeyAdmin ? [] :
    [{ value: slot.slotId, label: labels[index]!, badge: home.sourceName(slot, 'badge') }]);
  const hasMultipleSlots = catalogs.length > 1;
  const adminSlots = slots.filter(slot => !unavailable.includes(slot.slotId) && slot.capabilities.includes('declarativeAdmin'));
  const preferredAccount = home.accounts.find(acc => acc.slot.slotId === preferredSlotId) ?? home.accounts[0];
  const trackSettings = preferredAccount && trackSettingsForAccount(preferredAccount.model, localePrefs.values);

  const tabs: readonly { id: SettingsTabId; label: string; icon: IconName }[] = [
    { id: 'sources', label: t('home:sourcesAndPlugins'), icon: 'layers' },
    { id: 'display', label: t('home:display'), icon: 'sliders' },
    { id: 'i18n', label: t('home:languageAndRegion'), icon: 'globe' },
    { id: 'quality', label: t('home:networkAndQuality'), icon: 'quality' },
  ];
  const activeTabObj = tabs.find(item => item.id === tab) ?? tabs[0]!;

  async function syncTrackDefaultsToPreferredServer() {
    if (!preferredAccount || !trackSettings || trackSyncBusy) return;
    setTrackSyncBusy(true);
    setTrackSyncNotice('');
    try {
      const updated = await source.home.updatePresentation(preferredAccount.slot.slotId, preferredAccount.model.revision, {
        settings: trackSettings,
      });
      home.replace(preferredAccount.slot.slotId, updated);
      setTrackSyncNotice(t('home:syncTracksSaved', { name: home.sourceName(preferredAccount.slot) }));
    } catch {
      setTrackSyncNotice(t('library:requestError'));
    } finally {
      setTrackSyncBusy(false);
    }
  }

  const groupChoices = searchChoices(searchScope, slots, t('catalog:localFiles'));

  const navigation = (
    <nav className="mm-settings-sidebar" aria-label={t('home:settings')} onKeyDown={moveMenuFocus}>
      <div className="mm-settings-sidebar-title">{t('home:settings')}</div>
      {tabs.map(item => (
        <button
          key={item.id}
          type="button"
          className="mm-settings-tab"
          aria-current={tab === item.id ? 'page' : undefined}
          data-focus-fallback={tab === item.id ? '' : undefined}
          onClick={() => { setTab(item.id); setChoosing(false); }}
        >
          <Icon name={item.icon} size={17} />
          <span>{item.label}</span>
        </button>
      ))}
      {(adminSlots.length === 1 || hasAccounts) && (
        <div className="mm-settings-sidebar-foot">
          {adminSlots.length === 1 && (
            <button
              type="button"
              className="mm-settings-tab"
              disabled={busy}
              onClick={() => { setChoosing(false); onManageServer(adminSlots[0]!.slotId); }}
            >
              <Icon name="server" size={17} />
              <span>{t('admin:title')}</span>
            </button>
          )}
          {hasAccounts && (
            <button
              type="button"
              className="mm-settings-tab"
              disabled={busy}
              aria-haspopup="dialog" onClick={event => {
                event.currentTarget.focus({ preventScroll: true });
                setChoosing(false); onSignOut();
              }}
            >
              <Icon name="user" size={17} />
              <span>{t('library:signOut')}</span>
            </button>
          )}
        </div>
      )}
    </nav>
  );

  return (
    <Modal
      title={t('home:settings')}
      hideTitle
      className="mm-settings-modal"
      dismissOnBackdrop
      onCancel={() => { if (!busy) onClose(); }}
    >
      <header className="mm-topbar mm-settings-bar">
        <BrandScopeCapsule {...capsule} disabled={busy} onBack={onClose} onNavigate={onClose} onAddSource={undefined} />
      </header>
      <div className="mm-settings-sheet">
        {choosing ? <AnchoredPopover title={t('home:settings')} hideHeader trigger={sectionButton} sheetOnCompact={false}
          width={274} onClose={() => setChoosing(false)}>{navigation}</AnchoredPopover> : navigation}
        <div className="mm-settings-pane">
          <header className="mm-settings-head">
            <h3>{activeTabObj.label}</h3>
            <button ref={sectionButton} type="button" className="mm-settings-section" data-focus-fallback="" aria-haspopup="dialog"
              aria-expanded={choosing} title={activeTabObj.label} onClick={() => setChoosing(true)}
              onKeyDown={event => {
                if (event.key === 'ArrowDown') { event.preventDefault(); setChoosing(true); }
              }}>
              <span>{activeTabObj.label}</span><Icon name="down" size={16} />
            </button>
          </header>
          <div className="mm-settings-body" ref={body}>
            {tab === 'sources' && <>
              <section className="mm-settings-card" aria-label={t('library:sources')}>
                <div className="mm-settings-card-head">
                  <h4>{t('library:sources')}</h4>
                  <div className="mm-source-actions">
                    {slots.length > 1 && capsule.onOrderSources && <IconButton icon="sort" label={t('library:reorderSources')}
                      aria-haspopup="dialog" aria-disabled={busy} onClick={event => {
                        event.currentTarget.focus({ preventScroll: true });
                        capsule.onOrderSources?.();
                      }} />}
                    <button type="button" className="primary" aria-haspopup="dialog" disabled={busy} onClick={onStartAddSource}>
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
                      ...catalogs,
                    ]}
                    onChange={onChangeScope}
                  />
                )}

                {/* A standalone catalog is managed in Discover. Mixed views also need its position in the source order. */}
                {(hasAccounts || slots.length > 1) && <ol className="mm-source-list">
                  {slots.map((slot, index) => {
                    const discovery = discoveryIds.has(slot.pluginId);
                    const watchDestination = watchDestinations.find(choice => choice.originSlotId === slot.slotId);
                    const room = watchRooms.find(choice => choice.value === slot.slotId);
                    return (
                      <li key={slot.slotId} className="mm-source-item">
                        <div className="mm-source-heading">
                          <SourceSummary slot={slot} index={slots.length > 1 ? index : undefined}
                            preferred={hasMultipleSlots && slot.playable ? preferredSlotId : undefined} />
                          <SourceMenu slot={slot} label={labels[index]!} busy={busy} error={error} rename={discovery ? undefined : onRenameSlot}>
                            {slot.playable && preferredSlotId !== slot.slotId && <button type="button"
                              className="anchored-popover-item" disabled={busy || unavailable.includes(slot.slotId)}
                              onClick={() => onPreferSlot(slot.slotId)}><Icon name="pin" size={17} />{t('home:setPreferred')}</button>}
                            {!profile.isLocked(slot.slotId) && !unavailable.includes(slot.slotId) &&
                              <button type="button" className="anchored-popover-item" disabled={busy} onClick={() => onReauthenticate(slot)}>
                                <Icon name={slot.playable || slot.isApiKeyAdmin ? 'reload' : 'settings'} size={17} />
                                {t(slot.playable || slot.isApiKeyAdmin ? 'home:reconnect' : 'home:settings')}</button>}
                            {(!discovery || slots.some(other => other !== slot && other.pluginId === slot.pluginId)) &&
                              <button type="button" className="anchored-popover-item" data-danger="true" disabled={busy}
                                aria-haspopup="dialog" onClick={() => onRemoveSlot(slot.slotId, discovery)}>
                                <Icon name="trash" size={17} />{t(discovery ? 'common:delete' : 'library:removeSource')}</button>}
                          </SourceMenu>
                        </div>
                        <div className="source-actions mm-source-actions">
                          {onReceive && slot.enabled && slot.playable && !slot.isApiKeyAdmin && !profile.isLocked(slot.slotId)
                            && !unavailable.includes(slot.slotId) && slot.capabilities.includes('devicePlayback') &&
                            <button type="button" className="secondary" disabled={busy}
                              aria-label={hasMultipleSlots ? t('library:receiveHere') + ' · ' + home.sourceName(slot) : undefined}
                              onClick={() => onReceive(slot.slotId)}>
                              <Icon name="tv" size={16} />{t('library:receiveHere')}
                            </button>}
                          {room && <button type="button" className="secondary" disabled={busy}
                            aria-label={watchRooms.length > 1 ? t('library:syncPlay') + ' · ' + room.label : undefined}
                            onClick={() => onOpenSyncPlay(slot.slotId)}>
                            <Icon name="people" size={16} />{t('library:syncPlay')}
                          </button>}
                          {slot.capabilities.includes('profileLock') && (!unavailable.includes(slot.slotId) || profile.isLocked(slot.slotId)) &&
                            <button type="button" className="secondary" disabled={busy} onClick={() => profile.open(slot)}>
                              {t(profile.isLocked(slot.slotId) ? 'library:unlockProfile' : profile.enabled(slot.slotId)
                                ? 'library:disableProfileLock' : 'library:enableProfileLock')}
                            </button>}
                          {!profile.isLocked(slot.slotId) && unavailable.includes(slot.slotId) && <button type="button" className="secondary" disabled={busy} onClick={() => onReauthenticate(slot)}>
                            {t(slot.playable || slot.isApiKeyAdmin ? 'home:reconnect' : 'home:settings')}
                          </button>}
                          {watchDestination && (
                            <ChoiceMenu<string>
                              label={t('library:watchSyncOrigin', { name: slot.serverName + (slot.username ? ` (${slot.username})` : '') })}
                              value={watchDestination.targetSlotId ?? ''}
                              disabled={busy}
                              choices={[
                                { value: '', label: t('common:off') },
                                ...watchDestination.candidates.map(candidate => ({ value: candidate.slotId, label: candidate.label,
                                  disabled: candidate.unavailable, badge: candidate.unavailable
                                    ? t(profile.isLocked(candidate.slotId) ? 'library:profileLocked' : 'home:offline') : undefined })),
                              ]}
                              onChange={target => {
                                void source.call('setWatchSyncDestination', slot.slotId, target || null)
                                  .then(onSetWatchDestinations)
                                  .catch(() => undefined);
                              }}
                            />
                          )}
                          {!unavailable.includes(slot.slotId) && !profile.isLocked(slot.slotId) && slot.capabilities.includes('declarativeAccount') && (
                            <button type="button" className="secondary" disabled={busy} onClick={() => onManageAccount(slot.slotId)}>
                              {t('home:myAccount')}
                            </button>
                          )}
                          {!unavailable.includes(slot.slotId) && !profile.isLocked(slot.slotId) && slot.capabilities.includes('declarativeAdmin') && (
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => onManageServer(slot.slotId)}
                            >
                              {t('home:manage')}
                            </button>
                          )}
                        </div>
                        {!unavailable.includes(slot.slotId) && !profile.isLocked(slot.slotId) && (!playback || playback.supportsMatroskaWindows) && slot.capabilities.includes('externalMatroskaProxy') && (
                          <ProfileProxySettings source={source} slotId={slot.slotId} busy={busy} />
                        )}
                        {slot.playable && !unavailable.includes(slot.slotId) && !profile.isLocked(slot.slotId) && slot.capabilities.includes('approveDeviceSignIn') && (
                          <ApproveDeviceCode busy={busy} rule={plugins.find(entry => entry.id === slot.pluginId)?.deviceApproval}
                            approve={code => source.call('approveDeviceSignIn', slot.slotId, code)} />
                        )}
                      </li>
                    );
                  })}
                </ol>}
              </section>

              {(groupChoices.length > 1 || searchScope.custom.length > 0 || searchScope.failed) && (
                <section className="mm-settings-card" aria-label={t('home:aggregationGroups')}>
                  {searchScope.failed && <p role="alert">{t('common:preferenceError')}
                    <button type="button" className="secondary" onClick={() => void searchScope.reload()}>{t('common:retry')}</button>
                  </p>}
                  <div className="mm-settings-card-head">
                    <h4>{t('home:aggregationGroups')}</h4>
                    <button type="button" className="secondary" ref={createGroup} aria-haspopup="dialog" disabled={!groupChoices.length}
                      onClick={event => { event.currentTarget.focus({ preventScroll: true }); setGroupDraft(newSearchGroup()); }}>
                      <Icon name="plus" size={16} />{t('catalog:createGroup')}
                    </button>
                  </div>
                  <SearchGroupList scope={searchScope} choices={groupChoices} edit={setGroupDraft} onEmpty={() => createGroup.current?.focus()} />
                </section>
              )}
              {groupDraft && <SearchGroupEditor scope={searchScope} choices={groupChoices}
                initial={groupDraft} close={() => setGroupDraft(undefined)} />}

              {(plugins.length > 0 || (shell.workspaces?.length ?? 0) > 0) && (
                <section className="mm-settings-card" aria-label={t('library:installedPlugins')}>
                  <h4>{t('library:installedPlugins')}</h4>
                  <InstalledPlugins source={source} plugins={plugins} busy={busy} toggle={onTogglePlugin} configure={onConfigureCatalog} />
                </section>
              )}
            </>}

            {tab === 'display' && <>
              <section className="mm-settings-card mm-appearance-card" aria-label={t('home:appearance')}>
                <div className="mm-theme-picker" role="radiogroup" aria-label={t('home:appearance')}>
                  <span>{t('home:appearance')}</span>
                  <SegmentedControl<typeof theme.value> value={theme.value} onChange={theme.update} choices={[
                    { value: 'dark', label: t('home:settingsDark'), icon: <Icon name="moon" size={17} /> },
                    { value: 'light', label: t('home:settingsLight'), icon: <Icon name="sun" size={17} /> },
                  ]} />
                </div>
                <ChoiceMenu<typeof motion.value>
                  label={t('home:reduceMotion')}
                  value={motion.value}
                  choices={[
                    { value: 'system', label: t('common:system') },
                    { value: 'on', label: t('common:on') },
                    { value: 'off', label: t('common:off') },
                  ]}
                  onChange={motion.update}
                />
                {(theme.failed || motion.failed) && <p role="alert">{t('common:preferenceError')}</p>}
              </section>
              <section className="mm-settings-card" aria-label={t('home:display')}>
                <DeviceDisplaySwitches home={home} failed={automatic.failed || danmaku.failed}>
                  <SettingSwitch
                    label={t('danmaku:enable')}
                    description={t('danmaku:autoMatchHint')}
                    checked={danmaku.value === 'true'}
                    onChange={next => danmaku.update(next ? 'true' : 'false')}
                  />
                  <SettingSwitch
                    label={t('player:autoFullscreen')}
                    checked={automatic.value === 'true'}
                    onChange={next => automatic.update(next ? 'true' : 'false')}
                  />
                </DeviceDisplaySwitches>
              </section>
            </>}

            {tab === 'i18n' && (
              <section className="mm-locale-settings" aria-label={t('home:languageAndRegion')}>
                <div className="mm-settings-card mm-i18n-dimension">
                  <ChoiceMenu<string>
                    label={t('home:uiLanguage')}
                    description={t('home:uiLanguageHint')}
                    value={localePrefs.uiLocale.value}
                    choices={[
                      { value: 'system', label: t('common:automatic') },
                      ...supportedLocaleCatalog,
                    ]}
                    onChange={value => localePrefs.uiLocale.update(value)}
                  />
                  <ChoiceMenu<string>
                    label={t('home:formatLocale')}
                    description={t('home:formatLocaleHint')}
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
                  <ChoiceMenu<string>
                    label={t('home:metadataLocale')}
                    description={t('home:metadataLocaleHint')}
                    value={localePrefs.metadataLocale.value}
                    choices={[
                      { value: 'follow-ui', label: t('home:uiLanguage') },
                      ...supportedLocaleCatalog,
                    ]}
                    onChange={value => localePrefs.metadataLocale.update(value)}
                  />
                </div>
                <div className="mm-settings-card mm-i18n-dimension" role="group" aria-label={t('home:trackPreferences')}>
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
                  <ChoiceMenu<string>
                    label={t('catalog:subtitleMode')}
                    value={localePrefs.subtitleMode.value}
                    choices={displayMenus.subtitleMode.map(mode => ({
                      value: mode,
                      label: t(`catalog:${mode}` as const),
                    }))}
                    onChange={value => localePrefs.subtitleMode.update(value as typeof localePrefs.subtitleMode.value)}
                  />
                  {preferredAccount && trackSettings && (
                    <div className="mm-source-actions">
                      <button
                        type="button"
                        className="secondary"
                        disabled={trackSyncBusy}
                        onClick={() => void syncTrackDefaultsToPreferredServer()}
                      >
                        <Icon name="server" size={16} />
                        {t('home:syncTracksToServer')} ({home.sourceName(preferredAccount.slot)})
                      </button>
                      {trackSyncNotice && <span role="status" className="mm-settings-note">{trackSyncNotice}</span>}
                    </div>
                  )}
                </div>
                <div className="mm-settings-card mm-i18n-dimension">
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
                    description={t('home:cjkGlyphsHint')}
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
                {localePrefs.failed && <p role="alert">{t('common:preferenceError')}</p>}
              </section>
            )}

            {tab === 'quality' && <QualitySettingsPanel source={source} locale={resolveFormatLocale(localePrefs.formatLocale.value)}
              slots={slots.filter(slot => slot.enabled && slot.playable && slot.userId && !slot.isApiKeyAdmin &&
                !profile.isLocked(slot.slotId) && !unavailable.includes(slot.slotId))} />}

            {error && <p role="alert" className="error">{t(error)}</p>}
          </div>
        </div>
      </div>
    </Modal>
  );
}

function QualitySettingsPanel({ source, slots, locale }: { source: Source; slots: readonly ConnectionSlot[]; locale: string }) {
  const t = useMessages();
  const tests = useTransferTest({
    testTransfer: (slotId, id) => source.call('testTransfer', slotId, id),
    cancelTransferTest: (slotId, id) => source.call('cancelTransferTest', slotId, id),
  }, slots, locale);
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
  // Loading preferences inserts several rows above the transfer controls.
  // Keep the controls out of the hit area until their position is known.
  const loading = !values && !error;
  const networkGroups = [
    { title: t('library:networkStandard'), video: 'standardVideo', music: 'standardMusic' },
    { title: t('library:networkMetered'), video: 'meteredVideo', music: 'meteredMusic' },
  ] as const;

  return (
    <>
      <section className="mm-settings-card" aria-label={t('library:qualityDefaults')} aria-busy={loading || pending}>
        {loading && <p role="status">{t('library:loading')}</p>}
        {values && <>
          <ChoiceMenu<string>
            label={t(networkField.labelKey)}
            description={t('library:qualityDefaultsNote')}
            value={values.network}
            choices={networkField.choices.map(choice => ({ value: choice.value, label: t(choice.labelKey) }))}
            disabled={pending}
            onChange={value => void update(parseQualityDefaults({ ...values, network: value }))}
          />
          <div className="mm-settings-grid-2">
            {networkGroups.map(group => (
              <div className="mm-settings-subcard" key={group.video} role="group" aria-label={group.title}>
                <strong>{group.title}</strong>
                {qualitySettings.filter(field => field.key === group.video || field.key === group.music).map(field => (
                  <ChoiceMenu<string>
                    key={field.key}
                    label={t(field.labelKey)}
                    shortLabel={t(field.key === group.video ? 'player:videos' : 'library:music')}
                    value={values[field.key]}
                    choices={field.choices.map(choice => ({ value: choice.value, label: t(choice.labelKey) }))}
                    disabled={pending}
                    onChange={value => void update(parseQualityDefaults({ ...values, [field.key]: value }))}
                  />
                ))}
              </div>
            ))}
          </div>
        </>}
        {error && <p role="alert">{t('library:qualityError')}
          {!values && <button type="button" className="secondary" onClick={() => void update()}>{t('common:retry')}</button>}
        </p>}
      </section>
      <OutboundProxySettings />
      {!loading && tests.length > 0 && <section className="mm-settings-card" aria-label={t('library:transferTitle')}>
        <h4>{t('library:transferTitle')}</h4>
        <p className="mm-transfer-note">{t('library:transferNote')}</p>
        <div className="mm-settings-grid-2">
          {tests.map(row => <div key={row.slotId} className="mm-settings-subcard mm-transfer" role="group" aria-label={row.label}>
            <strong dir="auto">{row.label}</strong>
            <div role={row.failed ? 'alert' : 'status'} aria-atomic="true">
              {row.status}
              {row.suggestion && <div>{row.suggestion}</div>}
            </div>
            <button type="button" className="secondary" disabled={row.disabled} onClick={row.press}>{row.action}</button>
          </div>)}
        </div>
      </section>}
    </>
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
      <summary>{t('library:webMkvProxy')}<Icon name="down" size={16} /></summary>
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

function ApproveDeviceCode({ busy, approve, rule }: {
  busy: boolean; approve(code: string): Promise<void>; rule?: RegisteredSourcePluginInfo['deviceApproval'];
}) {
  const t = useMessages();
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<LibraryMessage>();
  return (
    <details>
      <summary>{t('library:approveDeviceSignIn')}<Icon name="down" size={16} /></summary>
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
          {deviceApprovalLabel(rule)}
          <input
            value={code}
            required
            maxLength={256}
            inputMode={rule?.input ?? 'text'}
            autoCapitalize="off"
            spellCheck={false}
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
