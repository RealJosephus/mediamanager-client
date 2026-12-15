import { breakpoints, tileColumns, type IconName } from '@mediamanager/design-tokens';
import type { ConnectionSlot, RegisteredPluginStatus } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import { createContext, useContext, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { FolioAppIcon, FolioSymbol } from './brand';
import { Icon } from './icon';
import { LocalShelves } from './local-shelves';
import { sourceRank } from '@mediamanager/app-state/accounts';
import type { LocalSearchItem } from './search-sources';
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
  onChooseVideos?(): void;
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
  library: boolean; stream?(): void; toggle(): void; folder?(): void; files?(): void;
}) {
  const t = useMessages();
  const action = (label: string, icon: IconName, click: () => void) =>
    <button className="mm-pill-btn" type="button" aria-label={label} title={label} onClick={click}>
      <Icon name={icon} size={17} /><span>{label}</span>
    </button>;
  return <div className="file-actions">
    {stream && action(t('home:openNetworkUrl'), 'link', stream)}
    {action(t(library ? 'player:localPlayback' : 'library:library'), library ? 'play' : 'library', toggle)}
    {folder && action(t('player:openFolder'), 'folder', folder)}
    {files && action(t('player:openFiles'), 'plus', files)}
  </div>;
}

export interface ScopeCapsuleProps {
  readonly disabled?: boolean;
  onNavigate?(): void;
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
  disabled,
  onNavigate,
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
  const capsuleRef = useRef<HTMLDivElement>(null);
  const peerRef = useRef<HTMLButtonElement>(null);
  const catalogSlots = slots.filter(slot => !slot.isApiKeyAdmin);
  const enabledWorkspaces = (shell.workspaces ?? []).filter(entry => entry.enabled);

  function act(fn?: () => void) {
    setOpen(false);
    onNavigate?.();
    fn?.();
  }

  return <>
    <div ref={capsuleRef} className="mm-brand-capsule">
      <button
        type="button"
        className="mm-brand-capsule-home"
        aria-label={t('home:startHub')}
        title={t('home:startHub')}
        data-active={inStartHub ? 'true' : undefined}
        disabled={disabled}
        onClick={() => act(onStartHub)}
      >
        <FolioSymbol size={20} />
      </button>
      <span className="mm-brand-capsule-sep" aria-hidden="true" />
      <button
        ref={peerRef}
        disabled={disabled}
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
      anchor={capsuleRef}
      onClose={() => setOpen(false)}
      width={308}
    >
      <div className="mm-scope-menu">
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
        {!!enabledWorkspaces.length && <div className="mm-scope-group-label">{t('home:onlineSites')}</div>}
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
          <div className="mm-scope-group-label">{t('library:sources')}</div>
          {catalogSlots.length > 1 && (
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
          {slots.map((slot, index) => {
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
                {slots.length > 1 ? <bdi dir="ltr" className="source-number">{sourceRank(index)}</bdi>
                  : <Icon name={slot.isApiKeyAdmin ? 'key' : 'server'} size={18} />}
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
  const input = useRef<HTMLInputElement>(null);
  const description = useId();
  if (!open) return null;
  function close() { setDraft(''); setInvalid(false); onClose(); }
  return (
    <Modal title={t('home:networkUrlTitle')} onCancel={close} dismissOnBackdrop>
      <form
        className="mm-stream-form"
        noValidate
        onSubmit={event => {
          event.preventDefault();
          const parsed = parseDirectStreamUrl(draft);
          if (!parsed) {
            setInvalid(true);
            input.current?.focus();
            return;
          }
          close();
          onPlay(parsed);
        }}
      >
        <input
          ref={input}
          type="url"
          aria-label={t('home:networkUrlLabel')}
          aria-describedby={description}
          aria-invalid={invalid || undefined}
          required
          autoComplete="off"
          spellCheck={false}
          autoFocus
          dir="ltr"
          placeholder="https://example.org/live"
          value={draft}
          onChange={event => {
            setDraft(event.currentTarget.value);
            if (invalid) setInvalid(false);
          }}
        />
        {invalid ? <p id={description} role="alert" className="error">{t('home:networkUrlError')}</p>
          : <p id={description}>{t('home:networkUrlHint')}</p>}
        <div className="mm-stream-actions">
          <button type="button" className="secondary" onClick={close}>{t('common:cancel')}</button>
          <button type="submit" className="primary"><Icon name="play" size={16} />{t('home:playStream')}</button>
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
  readonly expanded?: boolean;
  readonly active?: boolean;
  readonly rank?: string;
  onClick(): void;
}

function BentoTileGrid({ items, className }: { readonly items: readonly BentoItem[]; readonly className?: string }) {
  if (!items.length) return null;
  const cols = [0, breakpoints.medium, breakpoints.expanded].map(width => tileColumns(items.length, width));
  return (
    <div className={'mm-bento-grid' + (className ? ' ' + className : '')}>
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
          <button type="button" className="mm-tile mm-bento-tile" aria-expanded={item.expanded}
            data-active={item.active ? 'true' : undefined}
            aria-label={item.key === 'connect' ? item.title : undefined} aria-description={item.key === 'connect' ? item.subtitle : undefined}
            title={[item.title, item.subtitle].filter(Boolean).join(' · ')} onClick={item.onClick}>
            <span className="tile-icon-box">{item.rank ? <bdi dir="ltr" className="source-number">{item.rank}</bdi> : <Icon name={item.icon} size={18} />}</span>
            <span className="mm-bento-copy">
              <span className="mm-bento-title"><bdi>{item.title}</bdi></span>
              {item.subtitle && <span className="mm-bento-sub"><bdi>{item.subtitle}</bdi></span>}
            </span>
            <span className="tile-chevron"><Icon name={item.expanded === undefined ? 'chevron-right' : 'down'} size={14} /></span>
          </button>
        </div>
      ))}
    </div>
  );
}

export function StartHubView({
  connected,
  products,
  localItems,
  busy,
  slots,
  activeSlotId,
  mergedMode,
  preferredSlotId,
  fallbackQuickStart,
  pluginsPanel,
  localError,
  onConnect,
  onTogglePlugins,
  onOpenSettings,
  onSelectScope,
  onLocalMedia,
  onOpenLiveTv,
  onOpenMusic,
  onOpenBooks,
  onOpenPhotos,
  onOpenDownloads,
}: {
  readonly connected: boolean;
  readonly products?: string[];
  readonly localItems?: readonly LocalSearchItem[];
  readonly busy: boolean;
  readonly slots: readonly ConnectionSlot[];
  readonly activeSlotId?: string;
  readonly mergedMode?: boolean;
  readonly preferredSlotId?: string;
  readonly fallbackQuickStart?: ReactNode;
  readonly pluginsPanel?: ReactNode;
  readonly localError?: string;
  onConnect(): void;
  onTogglePlugins?(): void;
  onOpenSettings?(): void;
  onSelectScope(value: string): void;
  onLocalMedia?(): void;
  onOpenLiveTv?(): void;
  onOpenMusic?(): void;
  onOpenBooks?(): void;
  onOpenPhotos?(): void;
  onOpenDownloads?(): void;
}) {
  const t = useMessages();
  const shell = useShellActions();
  const hasShellQuickOpen = Boolean(shell.onChooseFiles || shell.onOpenFolder || shell.onOpenStreamModal);
  const catalogSlots = slots.filter(slot => !slot.isApiKeyAdmin);
  const enabledWorkspaces = (shell.workspaces ?? []).filter(entry => entry.enabled);

  const localFilterTiles: Array<{ key: string; icon: IconName; title: string; onClick(): void }> = [
    {
      key: 'local-videos',
      icon: 'film',
      title: t('home:bentoLocalVideo'),
      onClick: () => (shell.onChooseVideos ?? shell.onChooseFiles ?? onLocalMedia ?? shell.onOpenLocalStage)?.(),
    },
    {
      key: 'music',
      icon: 'music',
      title: t('home:bentoMusic'),
      onClick: () => (shell.onChooseMusic ?? onOpenMusic)?.(),
    },
    {
      key: 'books',
      icon: 'book-open',
      title: t('home:bentoBooks'),
      onClick: () => (shell.onChooseBooks ?? onOpenBooks)?.(),
    },
    {
      key: 'photos',
      icon: 'photo',
      title: t('home:bentoPhotos'),
      onClick: () => (shell.onChoosePhotos ?? onOpenPhotos)?.(),
    },
  ];

  const workspaceTiles: BentoItem[] = enabledWorkspaces.map(workspace => ({
    key: 'ws-' + workspace.id,
    icon: workspace.manifest.webMatches ? 'online-video' : 'globe',
    title: workspace.name,
    onClick: () => shell.onOpenWorkspace?.(workspace.id),
  }));

  const serverLibraries: Array<{ key: string; icon: IconName; label: string; onClick(): void }> = [];
  if (connected) {
    if (onOpenLiveTv) serverLibraries.push({ key: 'live', icon: 'live', label: t('library:liveTv'), onClick: onOpenLiveTv });
    if (onOpenMusic) serverLibraries.push({ key: 'srv-music', icon: 'music', label: t('library:music'), onClick: onOpenMusic });
    if (onOpenBooks) serverLibraries.push({ key: 'srv-books', icon: 'book-open', label: t('library:books'), onClick: onOpenBooks });
    if (onOpenPhotos) serverLibraries.push({ key: 'srv-photos', icon: 'photo', label: t('home:bentoPhotos'), onClick: onOpenPhotos });
    if (onOpenDownloads) serverLibraries.push({ key: 'downloads', icon: 'download', label: t('home:bentoDownloads'), onClick: onOpenDownloads });
  }

  const sourceTiles: BentoItem[] = [];
  if (connected) {
    if (catalogSlots.length > 1) {
      sourceTiles.push({
        key: 'all-sources',
        icon: 'layers',
        title: t('library:allSources'),
        subtitle: catalogSlots.map(slot => slot.serverName).join(' / '),
        active: !!mergedMode,
        onClick: () => onSelectScope('__merged__'),
      });
    }
    for (const [index, slot] of slots.entries()) {
      const subtitle = [
        slot.username,
        preferredSlotId === slot.slotId ? t('home:preferred') : undefined,
        !slot.playable ? (slot.isApiKeyAdmin ? t('home:admin') : t('library:metadataOnlyBadge')) : undefined,
      ].filter(Boolean).join(' · ');
      sourceTiles.push({
        key: slot.slotId,
        rank: slots.length > 1 ? sourceRank(index) : undefined,
        icon: slot.isApiKeyAdmin ? 'key' : 'server',
        title: slot.serverName,
        subtitle: subtitle || undefined,
        active: !mergedMode && activeSlotId === slot.slotId,
        onClick: () => onSelectScope(slot.slotId),
      });
    }
  }

  const leadSubtitle = connected
    ? slots.map(slot => slot.serverName).join(' · ')
    : t('home:welcomeSubtitle');

  return (
    <div className="mm-start-content">
      <header className="mm-start-hero">
        <FolioAppIcon size={48} />
        <div className="mm-start-hero-copy">
          <h1>{t(connected ? 'home:startHub' : 'home:welcome')}</h1>
          {leadSubtitle && <p className="mm-start-subtitle"><bdi>{leadSubtitle}</bdi></p>}
        </div>
      </header>

      {!busy && (
        <section className="mm-start-section" aria-label={t('home:contentSources')}>
          <div className="mm-start-section-head">
            <h2>{t('home:contentSources')}</h2>
            {!connected && onTogglePlugins && (
              <div className="mm-start-actions">
                <button type="button" className="secondary" aria-expanded={!!pluginsPanel} onClick={onTogglePlugins}>
                  <Icon name="layers" size={16} />{t('library:managePlugins')}<Icon name={pluginsPanel ? 'up' : 'down'} size={14} />
                </button>
              </div>
            )}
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

          {!connected ? (
            <button
              type="button"
              className="mm-connect-hero-card"
              aria-label={t('library:library')}
              aria-description={products?.join(' · ')}
              onClick={onConnect}
            >
              <span className="tile-icon-box mm-connect-hero-icon">
                <Icon name="server" size={22} />
              </span>
              <span className="mm-connect-hero-copy">
                <span className="mm-connect-hero-head">
                  <span className="mm-connect-hero-title">{t('home:connectServerTitle')}</span>
                  {!!products?.length && (
                    <span className="mm-protocol-pills" aria-hidden="true">
                      {products.map(product => <span key={product} className="mm-protocol-pill"><bdi>{product}</bdi></span>)}
                    </span>
                  )}
                </span>
                <span className="mm-connect-hero-lead">{t('home:connectServerLead')}</span>
              </span>
              <span className="mm-connect-hero-cta" aria-hidden="true">
                <span>{t('home:connectServerCta')}</span>
                <Icon name="chevron-right" size={14} />
              </span>
            </button>
          ) : (
            <>
              <BentoTileGrid items={sourceTiles} className="mm-server-bento" />
              {serverLibraries.length > 0 && (
                <div className="mm-server-libraries" role="group" aria-label={t('home:serverLibraries')}>
                  <span className="mm-server-libraries-label">{t('home:serverLibraries')}</span>
                  <div className="mm-server-libraries-pills">
                    {serverLibraries.map(item => (
                      <button key={item.key} type="button" className="secondary mm-server-lib-pill" onClick={item.onClick}>
                        <Icon name={item.icon} size={15} />
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
          {pluginsPanel && <div className="mm-start-plugins-card">{pluginsPanel}</div>}
        </section>
      )}

      {workspaceTiles.length > 0 && (
        <section className="mm-start-section" aria-label={t('home:onlineSites')}>
          <div className="mm-start-section-head">
            <h2>{t('home:onlineSites')}</h2>
          </div>
          <BentoTileGrid items={workspaceTiles} />
        </section>
      )}

      <section className="mm-start-section" aria-label={t('home:localPlaybackHub')}>
        <div className="mm-start-section-head">
          <h2>{t('home:localPlaybackHub')}</h2>
        </div>
        {hasShellQuickOpen ? (
          <div className="mm-local-hub-card">
            <div className="mm-local-hub-top">
              <div className="mm-local-hub-lead">
                <span className="tile-icon-box mm-local-hub-icon" aria-hidden="true">
                  <Icon name="folder" size={19} />
                </span>
                <div className="mm-local-hub-copy">
                  <strong>{t('home:quick')}</strong>
                  <span>{t('player:dropMedia')}</span>
                </div>
              </div>
              <div className="mm-start-actions mm-local-hub-actions">
                {shell.activeLocalLabel && (onLocalMedia ?? shell.onOpenLocalStage) && (
                  <button type="button" className="primary" onClick={() => (onLocalMedia ?? shell.onOpenLocalStage)?.()} dir="auto">
                    <Icon name="play" size={15} />
                    <bdi>{shell.activeLocalLabel}</bdi>
                  </button>
                )}
                {shell.onChooseFiles && (
                  <button type="button" className={shell.activeLocalLabel ? 'secondary' : 'secondary mm-local-primary-btn'} onClick={shell.onChooseFiles}>
                    <Icon name="film" size={16} />{t(shell.isNative ? 'player:openFile' : 'player:chooseFiles')}
                  </button>
                )}
                {shell.onOpenFolder && (
                  <button type="button" className="secondary" onClick={shell.onOpenFolder}>
                    <Icon name="folder" size={16} />{t('player:openFolder')}
                  </button>
                )}
                {shell.onOpenStreamModal && (
                  <button type="button" className="secondary" onClick={shell.onOpenStreamModal}>
                    <Icon name="link" size={16} />{t('home:openNetworkUrl')}
                  </button>
                )}
                {shell.extraQuickActions}
              </div>
            </div>
            {(localError ?? shell.localError) && <p role="alert" className="error mm-local-hub-error">{localError ?? shell.localError}</p>}
            <div className="mm-local-hub-filters" role="group" aria-label={t('home:localFilterHint')}>
              <span className="mm-local-filter-label">{t('home:localFilterHint')}</span>
              <div className="mm-local-chip-row">
                {localFilterTiles.map(item => (
                  <button key={item.key} type="button" className="mm-bento-tile mm-local-chip" onClick={item.onClick}>
                    <Icon name={item.icon} size={15} />
                    <span className="mm-bento-title"><bdi>{item.title}</bdi></span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <>
            {fallbackQuickStart}
            {(localError ?? shell.localError) && <p role="alert" className="error">{localError ?? shell.localError}</p>}
          </>
        )}
        {!!localItems?.length && <LocalShelves items={localItems} />}
      </section>
    </div>
  );
}
