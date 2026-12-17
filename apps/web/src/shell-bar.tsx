import { breakpoints, tileColumns, type IconName } from '@mediamanager/design-tokens';
import type { ConnectionSlot, RegisteredPluginStatus } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import { createContext, useContext, useId, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { FolioSymbol } from './brand';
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
  workspaceMenu?: WorkspaceMenu;
  showWorkspaceMenu?(button: HTMLButtonElement, leave: () => Promise<void>): void;
  readonly isNative?: boolean;
  readonly activeLocalLabel?: string;
  readonly localError?: string;
  readonly workspaces?: readonly RegisteredPluginStatus[];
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

export function AppSettingsButton({ open, count, disabled, detail }: {
  open(): void; count?: number; disabled?: boolean; detail?: boolean;
}) {
  const t = useMessages();
  return <button type="button" className={detail ? 'secondary app-settings' : 'mm-pill-btn mm-pill-btn--icon app-settings'}
    disabled={disabled} onClick={open} aria-haspopup="dialog" aria-label={t('home:settings')} title={t('home:settings')}
    aria-description={count ? t('library:sources') + ' (' + count + ')' : undefined}>
    <Icon name="settings" size={19} />
  </button>;
}

export type DiscoveryLink = { id: string; name: string; active: boolean; open(): void };

export interface ScopeCapsuleProps {
  readonly discoveryLinks?: readonly DiscoveryLink[];
  readonly disabled?: boolean;
  onBack?(): void;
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
  onOrderSources?(): void;
  onAddSource?(): void;
}

interface ScopeMenuAnchor {
  trigger: RefObject<HTMLElement | null>;
  anchor: RefObject<HTMLElement | null>;
  close(): void;
}

export interface WorkspaceMenu extends ScopeMenuAnchor {
  workspaceId: string;
  choose(action: () => void): void;
}

export function BrandScopeCapsule(props: ScopeCapsuleProps) {
  const { disabled, onBack, onNavigate, scopeLabel, inStartHub, onStartHub } = props;
  const t = useMessages();
  const [open, setOpen] = useState(false);
  const capsuleRef = useRef<HTMLDivElement>(null);
  const peerRef = useRef<HTMLButtonElement>(null);

  const leadingLabel = t(onBack ? 'library:musicBack' : 'home:startHub');
  return <>
    <div ref={capsuleRef} className="mm-brand-capsule">
      <button
        type="button"
        className="mm-brand-capsule-home"
        aria-label={leadingLabel}
        title={leadingLabel}
        data-active={!onBack && inStartHub ? 'true' : undefined}
        disabled={disabled}
        onClick={onBack ?? (() => { setOpen(false); onNavigate?.(); onStartHub(); })}
      >
        {onBack ? <Icon name="back" size={18} /> : <FolioSymbol size={20} />}
      </button>
      <span className="mm-brand-capsule-sep" aria-hidden="true" />
      <button
        ref={peerRef}
        disabled={disabled}
        type="button"
        className="mm-brand-capsule-peer"
        aria-label={t('home:scopeSwitcher')}
        aria-description={scopeLabel}
        title={scopeLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
        onKeyDown={event => {
          if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); }
        }}
      >
        <bdi className="mm-brand-capsule-label">{props.inLocalMedia
          ? <><span className="scope-full">{scopeLabel}</span><span className="scope-short">{t('home:files')}</span></>
          : scopeLabel}</bdi>
        <span className="mm-brand-capsule-chevron"><Icon name="down" size={14} /></span>
      </button>
    </div>
    {open && <ScopeMenu {...props} trigger={peerRef} anchor={capsuleRef} close={() => setOpen(false)} />}
  </>;
}

export function ScopeMenu({
  discoveryLinks = [], inStartHub = false, inLocalMedia = false, slots = [], activeSlotId,
  preferredSlotId, mergedMode = false, onStartHub, onNavigate, onLocalMedia, onSelectScope,
  onOrderSources, onAddSource, trigger, anchor, close, workspaceId, choose,
}: ScopeCapsuleProps & ScopeMenuAnchor & Partial<Pick<WorkspaceMenu, 'workspaceId' | 'choose'>>) {
  const t = useMessages();
  const shell = useShellActions();
  const catalogSlots = slots.filter(slot => !slot.isApiKeyAdmin);
  const enabledWorkspaces = (shell.workspaces ?? []).filter(entry => entry.enabled);
  const localStage = (!inStartHub || shell.isNative || shell.activeLocalLabel) && (onLocalMedia ?? shell.onOpenLocalStage);
  function act(fn: () => void) {
    if (choose) { choose(fn); return; }
    close();
    onNavigate?.();
    fn();
  }
  return <AnchoredPopover
      title={t('home:scopeSwitcher')}
      hideHeader
      trigger={trigger}
      anchor={anchor}
      sheetOnCompact={false}
      onClose={close}
      width={slots.length || enabledWorkspaces.length || discoveryLinks.length ? 300 : 224}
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
        {localStage && (
          <button
            type="button"
            className="mm-scope-item"
            data-active={inLocalMedia ? 'true' : undefined}
            onClick={() => act(localStage)}
          >
            <Icon name="folder" size={18} />
            <span className="mm-scope-item-text">
              <span className="mm-scope-item-title">{t('home:localMedia')}</span>
            </span>
            {inLocalMedia && <span className="mm-scope-check"><Icon name="check" size={16} /></span>}
          </button>
        )}
        {!!discoveryLinks.length && <div className="mm-scope-group-label">{t('library:discover')}</div>}
        {discoveryLinks.map(link => <button key={link.id} type="button" className="mm-scope-item"
          data-active={!workspaceId && !inStartHub && link.active ? 'true' : undefined} onClick={() => act(link.open)}>
          <Icon name="film" size={18} />
          <span className="mm-scope-item-text"><bdi className="mm-scope-item-title">{link.name}</bdi></span>
          {!workspaceId && !inStartHub && link.active && <span className="mm-scope-check"><Icon name="check" size={16} /></span>}
        </button>)}
        {!!enabledWorkspaces.length && <div className="mm-scope-group-label">{t('home:onlineSites')}</div>}
        {enabledWorkspaces.map(entry => (
          <button
            key={entry.id}
            type="button"
            className="mm-scope-item"
            data-active={entry.id === workspaceId || undefined}
            aria-current={entry.id === workspaceId ? 'page' : undefined}
            onClick={() => entry.id === workspaceId ? close() : act(() => shell.onOpenWorkspace?.(entry.id))}
          >
            <Icon name={entry.manifest.webMatches ? 'online-video' : 'globe'} size={18} />
            <span className="mm-scope-item-text">
              <span className="mm-scope-item-title"><bdi>{entry.name}</bdi></span>
            </span>
            {entry.id === workspaceId && <span className="mm-scope-check"><Icon name="check" size={16} /></span>}
          </button>
        ))}

        {slots.some(slot => !discoveryLinks.some(link => link.id === slot.slotId)) && onSelectScope && <>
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
            if (discoveryLinks.some(link => link.id === slot.slotId)) return null;
            const isActive = !inStartHub && !inLocalMedia && !mergedMode && activeSlotId === slot.slotId;
            const subtitle = [
              slot.username,
              preferredSlotId === slot.slotId ? t('home:preferred') : undefined,
              slot.isApiKeyAdmin ? t('home:admin') : undefined,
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

        {onAddSource && <>
          <div className="mm-scope-divider" role="separator" />
          {slots.length > 1 && onOrderSources && <button type="button" className="mm-scope-item" aria-haspopup="dialog"
            onClick={() => { close(); onOrderSources(); }}>
            <Icon name="sort" size={18} />
            <span className="mm-scope-item-text"><span className="mm-scope-item-title">{t('library:reorderSources')}</span></span>
          </button>}
          <button type="button" className="mm-scope-item" onClick={() => act(onAddSource)}>
            <Icon name="plus" size={18} />
            <span className="mm-scope-item-text">
              <span className="mm-scope-item-title">{t('library:connect')}</span>
            </span>
          </button>
        </>}
      </div>
    </AnchoredPopover>;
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
    <Modal title={t('home:networkUrlTitle')} className="input-prompt" onCancel={close} dismissOnBackdrop>
      <form
        className="connection-form"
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
        <div className="login-field">
          <input ref={input} type="url" inputMode="url" enterKeyHint="go" dir="ltr"
            aria-label={t('home:networkUrlLabel')} aria-describedby={description} aria-invalid={invalid || undefined}
            autoComplete="off" autoCapitalize="none" spellCheck={false} autoFocus required
            placeholder="https://example.org/live" value={draft}
            onChange={event => {
              setDraft(event.currentTarget.value);
              if (invalid) setInvalid(false);
            }} />
          {invalid
            ? <p id={description} role="alert" className="server-address-error"><Icon name="warning" size={14} />{t('home:networkUrlError')}</p>
            : <p id={description} className="field-hint">{t('home:networkUrlHint')}</p>}
        </div>
        <div className="login-actions">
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

function LocalFileButton() {
  const shell = useShellActions(), t = useMessages();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const file = <button type="button" className="secondary" data-reader-entry="files" onClick={shell.onChooseFiles}>
    <Icon name="file" size={16} />{t(shell.isNative ? 'player:openFile' : 'player:chooseFiles')}
  </button>;
  if (!shell.isNative) return file;
  // The host opens playable media directly. Books and photos use system document pickers.
  const options = [
    { title: t('home:bentoMusic'), icon: 'music', pick: shell.onChooseMusic },
    { title: t('home:bentoBooks'), icon: 'book-open', pick: shell.onChooseBooks },
    { title: t('home:bentoPhotos'), icon: 'photo', pick: shell.onChoosePhotos },
  ] as const;
  const label = t('home:localFilterHint');
  return <div className="mm-local-file-group">
    {file}
    <button type="button" className="secondary" ref={trigger} data-reader-entry="formats" title={label} aria-label={label}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <Icon name="down" size={16} />
    </button>
    {open && <AnchoredPopover title={label} trigger={trigger} hideHeader sheetOnCompact={false} align="end" width={252}
      onClose={() => setOpen(false)}>
      {options.map(({ title, icon, pick }) => pick && <button type="button" className="mm-scope-item" key={icon}
        onClick={() => { setOpen(false); pick(); }}>
        <Icon name={icon} size={17} />{title}
      </button>)}
    </AnchoredPopover>}
  </div>;
}

export function StartHubView({
  discoveryLinks = [],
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
  onOrderSources,
  onTogglePlugins,
  onSelectScope,
  onLocalMedia,
  onOpenLiveTv,
  onOpenMusic,
  onOpenBooks,
  onOpenPhotos,
  onOpenDownloads,
}: {
  readonly discoveryLinks?: readonly DiscoveryLink[];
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
  onOrderSources?(): void;
  onTogglePlugins?(): void;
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

  const workspaceTiles: BentoItem[] = enabledWorkspaces.map(workspace => ({
    key: 'ws-' + workspace.id,
    icon: workspace.manifest.webMatches ? 'online-video' : 'globe',
    title: workspace.name,
    onClick: () => shell.onOpenWorkspace?.(workspace.id),
  }));
  const discoveryTiles: BentoItem[] = discoveryLinks.map(link => ({
    key: link.id, title: link.name, subtitle: t('library:discoveryHint'), active: link.active, icon: 'film', onClick: link.open,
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
      if (discoveryLinks.some(link => link.id === slot.slotId)) continue;
      const subtitle = [
        slot.username,
        preferredSlotId === slot.slotId ? t('home:preferred') : undefined,
        slot.isApiKeyAdmin ? t('home:admin') : undefined,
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

  return (
    <div className="mm-start-content" data-setup={!connected || undefined}>
      <h1>{t(connected ? 'home:startHub' : 'home:welcome')}</h1>

      <section inert={busy} aria-busy={busy} className="mm-start-section" aria-label={t('home:contentSources')}>
        <div className="mm-start-section-head">
          <h2>{t('home:contentSources')}</h2>
          {!connected && onTogglePlugins && (
            <div className="mm-start-actions">
              <button type="button" className="secondary" aria-expanded={!!pluginsPanel} onClick={onTogglePlugins}>
                <Icon name="layers" size={16} />{t('library:managePlugins')}<Icon name={pluginsPanel ? 'up' : 'down'} size={14} />
              </button>
            </div>
          )}
          {connected && !!sourceTiles.length && (
            <div className="mm-start-actions">
              {slots.length > 1 && onOrderSources && <button type="button" className="secondary"
                aria-haspopup="dialog" onClick={onOrderSources}>
                <Icon name="sort" size={16} />{t('library:reorderSources')}
              </button>}
              <button type="button" className="secondary" onClick={onConnect}>
                <Icon name="plus" size={16} />{t('library:addSource')}
              </button>
            </div>
          )}
        </div>

        {!sourceTiles.length ? (
          <button
            type="button"
            className="mm-connect-hero-card"
            aria-label={t('library:library')}
            aria-description={[t('home:connectServerTitle'), ...products ?? []].join(' · ')}
            onClick={onConnect}
          >
            <span className="tile-icon-box mm-connect-hero-icon">
              <Icon name="server" size={22} />
            </span>
            <span className="mm-connect-hero-head">
              <span className="mm-connect-hero-title">{t('home:connectServerTitle')}</span>
              {!!products?.length && (
                <span className="mm-protocol-pills" aria-hidden="true">
                  {products.map(product => <span key={product} className="mm-protocol-pill"><bdi>{product}</bdi></span>)}
                </span>
              )}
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

      {workspaceTiles.length > 0 && (
        <section className="mm-start-section" aria-label={t('home:onlineSites')}>
          <div className="mm-start-section-head">
            <h2>{t('home:onlineSites')}</h2>
          </div>
          <BentoTileGrid items={workspaceTiles} />
        </section>
      )}

      <section className="mm-start-section" aria-label={t('home:localMedia')}>
        <div className="mm-start-section-head">
          <h2>{t('home:localMedia')}</h2>
        </div>
        {hasShellQuickOpen ? (
          <div className="mm-local-hub-card">
            <div className="mm-start-actions mm-local-hub-actions">
              {shell.activeLocalLabel && (onLocalMedia ?? shell.onOpenLocalStage) && (
                <button type="button" className="primary" onClick={() => (onLocalMedia ?? shell.onOpenLocalStage)?.()} dir="auto">
                  <Icon name="play" size={15} />
                  <bdi>{shell.activeLocalLabel}</bdi>
                </button>
              )}
              {shell.onChooseFiles && <LocalFileButton />}
              {shell.onOpenFolder && (
                <button type="button" className="secondary" data-reader-entry="folder" onClick={shell.onOpenFolder}>
                  <Icon name="folder" size={16} />{t('player:openFolder')}
                </button>
              )}
              {shell.onOpenStreamModal && (
                <button type="button" className="secondary" onClick={shell.onOpenStreamModal}>
                  <Icon name="link" size={16} />{t('home:openNetworkUrl')}
                </button>
              )}
            </div>
            {(localError ?? shell.localError) && <p role="alert" className="error mm-local-hub-error">{localError ?? shell.localError}</p>}
          </div>
        ) : (
          <>
            {fallbackQuickStart}
            {(localError ?? shell.localError) && <p role="alert" className="error">{localError ?? shell.localError}</p>}
          </>
        )}
      </section>

      {discoveryTiles.length > 0 && <section className="mm-start-section" aria-label={t('library:discover')} inert={busy}>
        <div className="mm-start-section-head"><h2>{t('library:discover')}</h2></div>
        <BentoTileGrid items={discoveryTiles} />
      </section>}

      {!!localItems?.length && <LocalShelves items={localItems} />}
    </div>
  );
}
