import { breakpoints, tileColumns, type IconName } from '@mediamanager/design-tokens';
import type { ConnectionSlot, RegisteredPluginStatus } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import { createContext, useContext, useRef, useState, type CSSProperties, type ReactNode } from 'react';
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
        {!!enabledWorkspaces.length && <div className="mm-scope-group-label">{t('home:spaces')}</div>}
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
        <input
          type="url"
          aria-label={t('home:networkUrlLabel')}
          aria-description={t('home:networkUrlHint')}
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
  readonly expanded?: boolean;
  readonly rank?: string;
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
          <button type="button" className="mm-tile mm-bento-tile" aria-expanded={item.expanded}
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
  preferredSlotId,
  fallbackQuickStart,
  pluginsPanel,
  localError,
  onConnect,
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
  readonly products?: string[];
  readonly localItems?: readonly LocalSearchItem[];
  readonly busy: boolean;
  readonly slots: readonly ConnectionSlot[];
  readonly preferredSlotId?: string;
  readonly fallbackQuickStart?: ReactNode;
  readonly pluginsPanel?: ReactNode;
  readonly localError?: string;
  onConnect(): void;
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
  const catalogSlots = slots.filter(slot => !slot.isApiKeyAdmin);
  const enabledWorkspaces = (shell.workspaces ?? []).filter(entry => entry.enabled);

  const featureTiles: BentoItem[] = [
    {
      key: 'local-videos',
      icon: 'film',
      title: t('home:bentoLocalVideo'),
      subtitle: shell.activeLocalLabel,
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
  if (!connected) {
    sourceTiles.push({ key: 'connect', icon: 'server', title: t('library:library'), subtitle: products?.join(' · '), onClick: onConnect });
  } else {
    if (catalogSlots.length > 1) {
      sourceTiles.push({
        key: 'all-sources',
        icon: 'layers',
        title: t('library:allSources'),
        subtitle: catalogSlots.map(slot => slot.serverName).join(' / '),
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
        onClick: () => onSelectScope(slot.slotId),
      });
    }
  }

  return (
    <div className="mm-start-content">
      <section className="mm-start-section">
        <div className="mm-start-header">
          <div className="mm-start-brand-lead">
            <FolioAppIcon size={44} />
            <h1>{t(connected ? 'home:start' : 'home:welcome')}</h1>
          </div>
          {hasShellQuickOpen && (
            <div className="mm-start-actions">
              {shell.onChooseFiles && (
                <button type="button" className="primary" onClick={shell.onChooseFiles}>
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
          )}
        </div>
        {!hasShellQuickOpen && fallbackQuickStart}
        {(localError ?? shell.localError) && <p role="alert" className="error">{localError ?? shell.localError}</p>}
        <BentoTileGrid items={featureTiles} />
      </section>

      {!busy && (
        <section className="mm-start-section">
          <div className="mm-start-section-head">
            <h2>{t(connected ? 'home:contentSources' : 'library:connect')}</h2>
            {!connected && onTogglePlugins && <div className="mm-start-actions">
              <button type="button" className="secondary" aria-expanded={!!pluginsPanel} onClick={onTogglePlugins}>
                <Icon name="layers" size={16} />{t('library:managePlugins')}<Icon name={pluginsPanel ? 'up' : 'down'} size={15} />
              </button>
            </div>}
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
          <BentoTileGrid items={sourceTiles} />
          {pluginsPanel}
        </section>
      )}
      {!!localItems?.length && <LocalShelves items={localItems} />}
    </div>
  );
}
