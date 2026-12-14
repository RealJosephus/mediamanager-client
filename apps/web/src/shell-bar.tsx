import { breakpoints, tileColumns, type IconName } from '@mediamanager/design-tokens';
import type { ConnectionSlot, RegisteredPluginStatus } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import { createContext, useContext, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { FolioAppIcon, FolioSymbol } from './brand';
import { Icon } from './icon';
import { Modal } from './modal';
import { AnchoredPopover } from './selection-controls';
import { parseDirectStreamUrl, type ParsedDirectStream } from './direct-stream';
import './shell-bar.css';

export { parseDirectStreamUrl, type ParsedDirectStream } from './direct-stream';

export interface ShellActionsContextValue {
  readonly isNative?: boolean;
  readonly activeLocalLabel?: string;
  readonly localError?: string;
  readonly workspaces?: readonly RegisteredPluginStatus[];
  readonly extraQuickActions?: ReactNode;
  onChooseFiles?(): void;
  onChooseMusic?(): void;
  onChooseBooks?(): void;
  onChoosePhotos?(): void;
  onOpenFolder?(): void;
  onOpenStreamModal?(): void;
  onOpenLocalStage?(): void;
  onOpenWorkspace?(pluginId: string, initialMedia?: string): void;
  onToggleWorkspacePlugin?(pluginId: string, enabled: boolean): Promise<void>;
}

const ShellActionsContext = createContext<ShellActionsContextValue>({});

export function ShellActionsProvider({ value, children }: { value: ShellActionsContextValue; children: ReactNode }) {
  return <ShellActionsContext.Provider value={value}>{children}</ShellActionsContext.Provider>;
}

export function useShellActions(): ShellActionsContextValue {
  return useContext(ShellActionsContext);
}

export function FileActions({ library, stream, toggle, folder, files }: {
  library: boolean; stream(): void; toggle(): void; folder?(): void; files?(): void;
}) {
  const t = useMessages();
  const action = (label: string, icon: IconName, click: () => void) =>
    <button className="mm-pill-btn" type="button" aria-label={label} title={label} onClick={click}>
      <Icon name={icon} size={17} /><span>{label}</span>
    </button>;
  return <div className="file-actions">
    {action(t('home:openNetworkUrl'), 'link', stream)}
    {action(t(library ? 'player:localPlayback' : 'library:library'), library ? 'play' : 'library', toggle)}
    {folder && action(t('player:openFolder'), 'folder', folder)}
    {files && action(t('player:openFiles'), 'plus', files)}
  </div>;
}

export interface ScopeCapsuleProps {
  readonly scopeLabel: string;
  readonly inStartHub?: boolean;
  readonly inLocalMedia?: boolean;
  readonly slots?: readonly ConnectionSlot[];
  readonly activeSlotId?: string;
  readonly preferredSlotId?: string;
  readonly mergedMode?: boolean;
  onStartHub(): void;
  onLocalMedia?(): void;
  onSelectScope?(value: string): void;
  onAddSource?(): void;
  onOpenSettings?(): void;
}

export function BrandScopeCapsule({
  scopeLabel,
  inStartHub = false,
  inLocalMedia = false,
  slots = [],
  activeSlotId,
  preferredSlotId,
  mergedMode = false,
  onStartHub,
  onLocalMedia,
  onSelectScope,
  onAddSource,
  onOpenSettings,
}: ScopeCapsuleProps) {
  const t = useMessages();
  const shell = useShellActions();
  const [open, setOpen] = useState(false);
  const peerRef = useRef<HTMLButtonElement>(null);
  const playableSlots = slots.filter(slot => slot.playable && !slot.isApiKeyAdmin);
  const enabledWorkspaces = (shell.workspaces ?? []).filter(entry => entry.enabled);

  function act(fn?: () => void) {
    setOpen(false);
    fn?.();
  }

  return <>
    <div className="mm-brand-capsule">
      <button
        type="button"
        className="mm-brand-capsule-home"
        aria-label={t('home:startHub')}
        title={t('home:startHub')}
        data-active={inStartHub ? 'true' : undefined}
        onClick={onStartHub}
      >
        <FolioSymbol size={20} />
      </button>
      <span className="mm-brand-capsule-sep" aria-hidden="true" />
      <button
        ref={peerRef}
        type="button"
        className="mm-brand-capsule-peer"
        aria-label={t('home:scopeSwitcher')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        <bdi className="mm-brand-capsule-label">{scopeLabel}</bdi>
        <span className="mm-brand-capsule-chevron"><Icon name="down" size={14} /></span>
      </button>
    </div>
    {open && <AnchoredPopover
      title={t('home:scopeSwitcher')}
      hideHeader
      trigger={peerRef}
      onClose={() => setOpen(false)}
      width={308}
    >
      <div className="mm-scope-menu">
        <div className="mm-scope-group-label">{t('home:quickAccess')}</div>
        <button
          type="button"
          className="mm-scope-item"
          data-active={inStartHub ? 'true' : undefined}
          onClick={() => act(onStartHub)}
        >
          <Icon name="layers" size={18} />
          <span className="mm-scope-item-text">
            <span className="mm-scope-item-title">{t('home:start')}</span>
          </span>
          {inStartHub && <span className="mm-scope-check"><Icon name="check" size={16} /></span>}
        </button>
        {(onLocalMedia || shell.onOpenLocalStage) && (
          <button
            type="button"
            className="mm-scope-item"
            data-active={inLocalMedia ? 'true' : undefined}
            onClick={() => act(onLocalMedia ?? shell.onOpenLocalStage)}
          >
            <Icon name="folder" size={18} />
            <span className="mm-scope-item-text">
              <span className="mm-scope-item-title">{t('home:localMedia')}</span>
            </span>
            {inLocalMedia && <span className="mm-scope-check"><Icon name="check" size={16} /></span>}
          </button>
        )}
        {enabledWorkspaces.map(entry => (
          <button
            key={entry.id}
            type="button"
            className="mm-scope-item"
            onClick={() => act(() => shell.onOpenWorkspace?.(entry.id))}
          >
            <Icon name={entry.manifest.webMatches ? 'online-video' : 'globe'} size={18} />
            <span className="mm-scope-item-text">
              <span className="mm-scope-item-title"><bdi>{entry.name}</bdi></span>
            </span>
          </button>
        ))}

        {slots.length > 0 && onSelectScope && <>
          <div className="mm-scope-divider" role="separator" />
          <div className="mm-scope-group-label">{t('library:sources')}</div>
          {playableSlots.length > 1 && (
            <button
              type="button"
              className="mm-scope-item"
              data-active={!inStartHub && !inLocalMedia && mergedMode ? 'true' : undefined}
              onClick={() => act(() => onSelectScope('__merged__'))}
            >
              <Icon name="layers" size={18} />
              <span className="mm-scope-item-text">
                <span className="mm-scope-item-title">{t('library:allSources')}</span>
              </span>
              {!inStartHub && !inLocalMedia && mergedMode && <span className="mm-scope-check"><Icon name="check" size={16} /></span>}
            </button>
          )}
          {slots.map(slot => {
            const isActive = !inStartHub && !inLocalMedia && !mergedMode && activeSlotId === slot.slotId;
            const subtitle = [
              slot.username,
              preferredSlotId === slot.slotId ? t('home:preferred') : undefined,
              !slot.playable ? (slot.isApiKeyAdmin ? t('home:admin') : t('library:metadataOnlyBadge')) : undefined,
            ].filter(Boolean).join(' · ');
            return (
              <button
                key={slot.slotId}
                type="button"
                className="mm-scope-item"
                data-active={isActive ? 'true' : undefined}
                onClick={() => act(() => onSelectScope(slot.slotId))}
              >
                <Icon name={slot.isApiKeyAdmin ? 'key' : 'server'} size={18} />
                <span className="mm-scope-item-text">
                  <span className="mm-scope-item-title"><bdi>{slot.serverName}</bdi></span>
                  {subtitle && <span className="mm-scope-item-sub"><bdi>{subtitle}</bdi></span>}
                </span>
                {isActive && <span className="mm-scope-check"><Icon name="check" size={16} /></span>}
              </button>
            );
          })}
        </>}

        {(shell.onChooseFiles || shell.onOpenFolder || shell.onOpenStreamModal || onAddSource || onOpenSettings) && <>
          <div className="mm-scope-divider" role="separator" />
          <div className="mm-scope-group-label">{t('home:quickActions')}</div>
          {shell.onChooseFiles && (
            <button type="button" className="mm-scope-item" onClick={() => act(shell.onChooseFiles)}>
              <Icon name="film" size={18} />
              <span className="mm-scope-item-text">
                <span className="mm-scope-item-title">{t(shell.isNative ? 'player:openFile' : 'player:chooseFiles')}</span>
              </span>
            </button>
          )}
          {shell.onOpenFolder && (
            <button type="button" className="mm-scope-item" onClick={() => act(shell.onOpenFolder)}>
              <Icon name="folder" size={18} />
              <span className="mm-scope-item-text">
                <span className="mm-scope-item-title">{t('player:openFolder')}</span>
              </span>
            </button>
          )}
          {shell.onOpenStreamModal && (
            <button type="button" className="mm-scope-item" onClick={() => act(shell.onOpenStreamModal)}>
              <Icon name="link" size={18} />
              <span className="mm-scope-item-text">
                <span className="mm-scope-item-title">{t('home:openNetworkUrl')}</span>
              </span>
            </button>
          )}
          {onAddSource && (
            <button type="button" className="mm-scope-item" onClick={() => act(onAddSource)}>
              <Icon name="plus" size={18} />
              <span className="mm-scope-item-text">
                <span className="mm-scope-item-title">{t('library:connect')}</span>
              </span>
            </button>
          )}
          {onOpenSettings && (
            <button type="button" className="mm-scope-item" onClick={() => act(onOpenSettings)}>
              <Icon name="sliders" size={18} />
              <span className="mm-scope-item-text">
                <span className="mm-scope-item-title">{t('home:settings')}</span>
              </span>
            </button>
          )}
        </>}
      </div>
    </AnchoredPopover>}
  </>;
}

export function NetworkStreamModal({ open, onClose, onPlay }: {
  readonly open: boolean;
  onClose(): void;
  onPlay(stream: ParsedDirectStream): void;
}) {
  const t = useMessages();
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState(false);
  if (!open) return null;
  function close() { setDraft(''); setInvalid(false); onClose(); }
  return (
    <Modal title={t('home:networkUrlTitle')} onCancel={close}>
      <form
        className="mm-stream-form"
        onSubmit={event => {
          event.preventDefault();
          const parsed = parseDirectStreamUrl(draft);
          if (!parsed) {
            setInvalid(true);
            return;
          }
          close();
          onPlay(parsed);
        }}
      >
        <p className="mm-stream-hint">{t('home:networkUrlHint')}</p>
        <label>
          {t('home:networkUrlLabel')}
          <input
            type="url"
            required
            autoComplete="off"
            spellCheck={false}
            autoFocus
            dir="ltr"
            placeholder="https://example.com/stream.m3u8"
            value={draft}
            onChange={event => {
              setDraft(event.currentTarget.value);
              if (invalid) setInvalid(false);
            }}
          />
        </label>
        {invalid && <p role="alert" className="error">{t('home:networkUrlError')}</p>}
        <div className="library-detail-actions">
          <button type="submit" className="primary"><Icon name="play" size={16} />{t('home:playStream')}</button>
          <button type="button" className="secondary" onClick={close}>{t('common:cancel')}</button>
        </div>
      </form>
    </Modal>
  );
}

interface BentoItem {
  readonly key: string;
  readonly icon: IconName;
  readonly title: string;
  readonly subtitle?: string;
  onClick(): void;
}

function BentoTileGrid({ items }: { readonly items: readonly BentoItem[] }) {
  if (!items.length) return null;
  const cols = [0, breakpoints.medium, breakpoints.expanded].map(width => tileColumns(items.length, width));
  return (
    <div className="mm-bento-grid">
      {items.map((item, i) => (
        <div
          key={item.key}
          className="mm-bento-cell"
          style={{
            '--compact-cols': cols[0]![i],
            '--medium-cols': cols[1]![i],
            '--large-cols': cols[2]![i],
          } as CSSProperties}
        >
          <button type="button" className="mm-bento-tile" onClick={item.onClick}>
            <span className="mm-bento-icon"><Icon name={item.icon} size={20} /></span>
            <span className="mm-bento-copy">
              <span className="mm-bento-title"><bdi>{item.title}</bdi></span>
              {item.subtitle && <span className="mm-bento-sub"><bdi>{item.subtitle}</bdi></span>}
            </span>
          </button>
        </div>
      ))}
    </div>
  );
}

export function StartHubView({
  connected,
  busy,
  slots,
  preferredSlotId,
  spaces,
  fallbackQuickStart,
  pluginsPanel,
  localError,
  onConnect,
  onSearch,
  onTogglePlugins,
  onOpenSettings,
  onSelectScope,
  onLocalMedia,
  onOpenMusic,
  onOpenBooks,
  onOpenPhotos,
  onOpenDownloads,
}: {
  readonly connected: boolean;
  readonly busy: boolean;
  readonly slots: readonly ConnectionSlot[];
  readonly preferredSlotId?: string;
  readonly spaces?: ReactNode;
  readonly fallbackQuickStart?: ReactNode;
  readonly pluginsPanel?: ReactNode;
  readonly localError?: string;
  onConnect(): void;
  onSearch?(): void;
  onTogglePlugins?(): void;
  onOpenSettings?(): void;
  onSelectScope(value: string): void;
  onLocalMedia?(): void;
  onOpenMusic?(): void;
  onOpenBooks?(): void;
  onOpenPhotos?(): void;
  onOpenDownloads?(): void;
}) {
  const t = useMessages();
  const shell = useShellActions();
  const hasShellQuickOpen = Boolean(shell.onChooseFiles || shell.onOpenFolder || shell.onOpenStreamModal);
  const playableSlots = slots.filter(slot => slot.playable && !slot.isApiKeyAdmin);
  const enabledWorkspaces = (shell.workspaces ?? []).filter(entry => entry.enabled);

  const featureTiles: BentoItem[] = [
    {
      key: 'local-videos',
      icon: 'film',
      title: t('home:bentoLocalVideo'),
      subtitle: shell.activeLocalLabel ?? t('home:localMedia'),
      onClick: () => (onLocalMedia ?? shell.onOpenLocalStage ?? shell.onChooseFiles)?.(),
    },
    {
      key: 'music',
      icon: 'music',
      title: t('home:bentoMusic'),
      onClick: () => (onOpenMusic ?? shell.onChooseMusic)?.(),
    },
    {
      key: 'books',
      icon: 'book-open',
      title: t('home:bentoBooks'),
      onClick: () => (onOpenBooks ?? shell.onChooseBooks)?.(),
    },
    {
      key: 'photos',
      icon: 'photo',
      title: t('home:bentoPhotos'),
      onClick: () => (onOpenPhotos ?? shell.onChoosePhotos)?.(),
    },
  ];
  for (const workspace of enabledWorkspaces) {
    featureTiles.push({
      key: 'ws-' + workspace.id,
      icon: workspace.manifest.webMatches ? 'online-video' : 'globe',
      title: workspace.name,
      onClick: () => shell.onOpenWorkspace?.(workspace.id),
    });
  }
  if (onOpenDownloads) {
    featureTiles.push({
      key: 'downloads',
      icon: 'download',
      title: t('home:bentoDownloads'),
      onClick: onOpenDownloads,
    });
  }

  const sourceTiles: BentoItem[] = [];
  if (playableSlots.length > 1) {
    sourceTiles.push({
      key: 'all-sources',
      icon: 'layers',
      title: t('library:allSources'),
      subtitle: playableSlots.map(slot => slot.serverName).join(' / '),
      onClick: () => onSelectScope('__merged__'),
    });
  }
  for (const slot of slots) {
    const subtitle = [
      slot.username,
      preferredSlotId === slot.slotId ? t('home:preferred') : undefined,
      !slot.playable ? (slot.isApiKeyAdmin ? t('home:admin') : t('library:metadataOnlyBadge')) : undefined,
    ].filter(Boolean).join(' · ');
    sourceTiles.push({
      key: slot.slotId,
      icon: slot.isApiKeyAdmin ? 'key' : 'server',
      title: slot.serverName,
      subtitle: subtitle || undefined,
      onClick: () => onSelectScope(slot.slotId),
    });
  }

  return (
    <div className="mm-start-hub">
      <section className="mm-start-section">
        <div className="mm-start-header">
          <div className="mm-start-brand-lead">
            <FolioAppIcon size={44} />
            <div>
              <h1>{t(connected ? 'home:start' : 'home:welcome')}</h1>
              <p>{t(shell.isNative ? 'home:local' : 'player:dropMedia')}</p>
            </div>
          </div>
          {(hasShellQuickOpen || (!connected && onOpenSettings)) && (
            <div className="mm-start-actions">
              {!connected && onOpenSettings && <button type="button" className="secondary" disabled={busy} onClick={onOpenSettings}>
                <Icon name="sliders" size={16} />{t('home:settings')}
              </button>}
              {onSearch && <button type="button" className="secondary" onClick={onSearch}>
                <Icon name="search" size={16} />{t('library:search')}
              </button>}
              {shell.onChooseFiles && (
                <button type="button" className="primary" onClick={shell.onChooseFiles}>
                  <Icon name="folder" size={16} />{t(shell.isNative ? 'player:openFile' : 'player:chooseFiles')}
                </button>
              )}
              {shell.onOpenFolder && (
                <button type="button" className="secondary" onClick={shell.onOpenFolder}>
                  {t('player:openFolder')}
                </button>
              )}
              {shell.onOpenStreamModal && (
                <button type="button" className="secondary" onClick={shell.onOpenStreamModal}>
                  <Icon name="link" size={16} />{t('home:openNetworkUrl')}
                </button>
              )}
              {shell.extraQuickActions}
              {shell.activeLocalLabel && (onLocalMedia ?? shell.onOpenLocalStage) && (
                <button type="button" className="secondary" dir="auto" onClick={onLocalMedia ?? shell.onOpenLocalStage}>
                  {shell.activeLocalLabel}
                </button>
              )}
            </div>
          )}
        </div>
        {!hasShellQuickOpen && fallbackQuickStart}
        {(localError ?? shell.localError) && <p role="alert" className="error">{localError ?? shell.localError}</p>}
        <BentoTileGrid items={featureTiles} />
      </section>

      {!busy && (
        <section className="mm-start-section">
          <div className="mm-start-section-head">
            <h2>{t('home:contentSources')}</h2>
            {connected && (
              <div className="mm-start-actions">
                <button type="button" className="secondary" onClick={onConnect}>
                  <Icon name="plus" size={16} />{t('library:addSource')}
                </button>
                {onOpenSettings && (
                  <button type="button" className="secondary" onClick={onOpenSettings}>
                    <Icon name="sliders" size={16} />{t('library:sources')}
                  </button>
                )}
              </div>
            )}
          </div>
          {connected ? (
            <BentoTileGrid items={sourceTiles} />
          ) : (
            <div className="mm-connect-banner">
              <div className="mm-connect-banner-lead">
                <span className="mm-bento-icon"><Icon name="library" size={20} /></span>
                <div>
                  <h3>{t('library:connect')}</h3>
                  <p>{t('home:connect')}</p>
                </div>
              </div>
              <div className="mm-connect-banner-actions">
                <button type="button" className="primary" onClick={onConnect}>{t('library:library')}</button>
                {onTogglePlugins && (
                  <button type="button" className="secondary" disabled={busy} onClick={onTogglePlugins}>
                    {t('library:managePlugins')}
                  </button>
                )}
              </div>
            </div>
          )}
          {spaces}
          {pluginsPanel}
        </section>
      )}
    </div>
  );
}
