import { isIconName, type IconName } from '@mediamanager/design-tokens';
import { message as t } from '@mediamanager/i18n';
import type { WorkspaceAction, WorkspaceChrome, WorkspaceSnapshot } from '@mediamanager/plugin-sdk';
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { centerOnResize } from './anchored-panel';
import { BrowserLocation } from './browser-address';
import { Icon } from './icon';
import { BrowserFilter, browserLink, copyLink, RecordMenu, useRecordFocus, useRemovalFocus } from './browser-records';
import { EmptyState } from './empty-state';
import { AnchoredPopover, menuButton, type MenuFocus } from './selection-controls';
import type { Execute } from './workspace-chrome';

type Tab = NonNullable<WorkspaceChrome['tabs']>[number];
type Menu = { id: string; point?: { x: number; y: number }; focus: MenuFocus };
type Move = { id: string; target: string; pointer: number; x: number; scroll: number; moved: boolean };

function TabLabel({ name, detail, location }: { name: string; detail?: string; location?: string }) {
  return <span className="record-label tab-record"><bdi>{name}</bdi>
    {detail && <small className={location ? 'tab-state' : undefined}><bdi>{detail}</bdi></small>}
    {location && <small className="record-location"><BrowserLocation url={location} /></small>}
  </span>;
}

export function RecentlyClosedTabs({ chrome, run, action, sheet }: {
  chrome: WorkspaceChrome; run: Execute; action: Execute;
  sheet: (list: ReactNode, notice: ReactNode) => ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const items = chrome.recentlyClosed?.items ?? [];
  const records = useRecordFocus(items.map(item => item.key),
    index => list.current?.querySelectorAll<HTMLButtonElement>('.recent-restore')[index],
    () => list.current?.closest('dialog'), chrome.closedTabUndo,
    (item, data) => item.id === 'reopen' ? action(item, data) : run(item, data));
  return sheet(<div className="space-grid recent-tabs" ref={list}>
    {items.map(({ key, restore, site, url, remove }, index) => {
      const label = <TabLabel name={restore.label} location={url} detail={url ? undefined : site} />;
      const actions: WorkspaceAction[] = [];
      if (chrome.reopenTab) actions.push({ ...restore, label: chrome.reopenTab.label, icon: 'reopen' });
      if (url && chrome.linkMenu) {
        actions.push({ id: 'reopenBackground', label: chrome.linkMenu.background, icon: 'plus', payload: restore.payload },
          copyLink(url, chrome.linkMenu.copy));
      }
      if (remove) actions.push(remove);
      return <RecordMenu key={key} className="recent-item" name={restore.label} description={url} header={label}
        actions={actions}
        swipe={chrome.linkMenu?.delete} run={records.execute} onFocus={() => records.remember(key, index)}>
        <button type="button" className="recent-restore" title={[restore.label, url].filter(Boolean).join('\n')}
          aria-description={url} {...browserLink(actions, records.execute, () => void action(restore))}>
          <Icon name={restore.icon && isIconName(restore.icon) ? restore.icon : 'globe'} />
          {label}
        </button>
      </RecordMenu>;
    })}
  </div>, records.notice);
}

export function BrowserTabs({ chrome, snapshot, run, sheet, drafts }: {
  chrome: WorkspaceChrome; snapshot: WorkspaceSnapshot; run: Execute;
  sheet?: (list: ReactNode, search: ReactNode) => ReactNode;
  drafts?: ReadonlyMap<string, { value: string }>;
}) {
  const all = chrome.tabs!, labels = chrome.tabMenu, active = snapshot.activeTabId;
  const vertical = !!sheet;
  // Keep the search field mounted even if closing a match makes the list short.
  const [searchable] = useState(vertical && all.length >= 6);
  const search = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState('');
  const query = filter.trim().toLocaleLowerCase();
  const sites = new Map(snapshot.tabs.filter(row => row.url !== 'about:blank').map(row => [row.tabId, row]));
  const tabs = query ? all.filter(tab =>
    [tab.label, sites.get(tab.tabId)?.url, drafts?.get(tab.tabId)?.value].some(value => value?.toLocaleLowerCase().includes(query))) : all;
  const reorder = !!labels && !query && tabs.length > 1;
  const list = useRef<HTMLElement | null>(null), trigger = useRef<HTMLButtonElement>(null);
  const [menu, show] = useState<Menu>();
  const menuIndex = tabs.findIndex(tab => tab.tabId === menu?.id);
  const item = tabs[menuIndex], url = item && sites.get(item.tabId)?.url;
  const drag = useRef<Move>(undefined);
  const pan = useRef<number>(0);
  const [drop, mark] = useState<{ from: string; to: string }>();
  const skipClick = useRef(false);
  const selected = () => list.current?.querySelector<HTMLButtonElement>('[data-selected=true] > button');
  const rowAt = (index: number) => list.current?.children[index]?.querySelector<HTMLButtonElement>('button');
  const remember = useRemovalFocus(tabs.map(tab => tab.tabId), vertical ? rowAt : selected, () => search.current);
  useLayoutEffect(() => { show(undefined); }, [active, tabs.length, query]);
  // Keep the place in the results while closing tabs. Only a new search starts at the top.
  useLayoutEffect(() => {
    if (!vertical) return;
    const node = list.current!;
    if (query) { node.scrollTop = 0; return; }
    return centerOnResize(node, () => node.querySelector('li:focus-within') ?? selected()?.parentElement ?? null);
  }, [vertical, query]);
  useLayoutEffect(() => {
    if (vertical) return;
    const node = list.current!;
    const reveal = () => {
      if (node.clientWidth) {
        // Fit whole tabs so a clipped neighbour cannot leave only its close button in view.
        const style = getComputedStyle(node), gap = parseFloat(style.columnGap);
        const min = parseFloat(style.getPropertyValue('--tab-min'));
        const slots = Math.max(1, Math.floor((node.clientWidth + gap) / (min + gap)));
        if (tabs.length > slots) node.style.setProperty('--tab-fit', (node.clientWidth + gap) / slots - gap + 'px');
        else node.style.removeProperty('--tab-fit');
      }
      selected()?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(node);
    let distance = 0, lastWheel = 0;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY || node.scrollWidth <= node.clientWidth) return;
      event.preventDefault();
      if (event.timeStamp - lastWheel > 180 || distance * event.deltaY < 0) distance = 0;
      lastWheel = event.timeStamp;
      distance += event.deltaMode ? Math.sign(event.deltaY) * 48 : event.deltaY;
      if (Math.abs(distance) < 48 || !node.children[1]) return;
      const step = node.children[1].getBoundingClientRect().left - node.children[0]!.getBoundingClientRect().left;
      node.scrollLeft += Math.sign(distance) * step;
      distance = 0;
    };
    const cancel = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || !drag.current?.moved) return;
      event.preventDefault(); event.stopPropagation();
      node.scrollLeft = drag.current.scroll;
      drag.current = undefined;
      mark(undefined);
    };
    node.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('keydown', cancel, true);
    return () => {
      cancelAnimationFrame(pan.current);
      resize.disconnect(); node.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', cancel, true);
    };
  }, [active, vertical, tabs.length]);

  function clearSearch() {
    setFilter('');
    search.current?.focus();
  }

  function openMenu(tab: Tab, button: HTMLButtonElement, point?: Menu['point']) {
    trigger.current = button;
    button.focus({ preventScroll: true });
    show({ id: tab.tabId, point, focus: point ? 'panel' : 'first' });
  }
  function move(tab: Tab, targetId: string, button: HTMLButtonElement | null) {
    if (!labels || targetId === tab.tabId) return;
    show(undefined);
    const action = { id: 'moveTab', label: tab.label, payload: { tabId: tab.tabId, targetId } };
    void Promise.resolve(run(action)).then(() => requestAnimationFrame(() => {
      if (!button?.isConnected || document.activeElement !== document.body && document.activeElement !== button) return;
      button.focus({ preventScroll: true });
      button.closest('[data-tab-id]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }));
  }
  function close(tab: Tab) {
    if (tab.close.disabled) return;
    show(undefined);
    void run(tab.close);
  }
  function key(event: KeyboardEvent<HTMLButtonElement>, tab: Tab, index: number) {
    if (event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && filter && !menu) {
      event.preventDefault(); event.stopPropagation();
      clearSearch();
      return;
    }
    if (labels && !event.altKey && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) {
      event.preventDefault(); event.stopPropagation();
      openMenu(tab, event.currentTarget);
      return;
    }
    const forward = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
    const offset = vertical ? event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
      : event.key === 'ArrowRight' ? forward : event.key === 'ArrowLeft' ? -forward : 0;
    if (reorder && offset && event.altKey && (vertical || event.shiftKey)) {
      event.preventDefault(); event.stopPropagation();
      const next = tabs[index + offset];
      if (next && !event.repeat) move(tab, next.tabId, event.currentTarget);
      return;
    }
    if (event.altKey || event.shiftKey) return;
    if (event.key === 'Delete' && !tab.close.disabled) {
      event.preventDefault();
      if (!event.repeat) close(tab);
      return;
    }
    if (!offset && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    if (offset === -1 && index === 0 && search.current) { search.current.focus(); return; }
    const at = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + offset + tabs.length) % tabs.length;
    const next = rowAt(at);
    next?.focus();
    if (!vertical) void Promise.resolve(run(tabs[at]!.select)).then(() => requestAnimationFrame(() => {
      // Waking a discarded view gives it a new native ID and replaces the tab button.
      if (!next?.isConnected && document.activeElement === document.body) selected()?.focus();
    }));
  }
  function dragging(event: PointerEvent<HTMLButtonElement>) {
    const state = drag.current;
    if (!state || state.pointer !== event.pointerId || !state.moved && Math.abs(state.x - event.clientX) < 6) return;
    cancelAnimationFrame(pan.current);
    const node = list.current!, box = node.getBoundingClientRect();
    const x = Math.max(box.left + 1, Math.min(event.clientX, box.right - 1));
    const step = x < box.left + 18 ? -9 : x > box.right - 18 ? 9 : 0;
    const update = () => {
      if (drag.current !== state) return;
      const hit = document.elementFromPoint(x, box.top + box.height / 2)?.closest<HTMLElement>('[data-tab-id]');
      const target = hit?.dataset.tabId && node.contains(hit) ? hit.dataset.tabId : state.target;
      if (!state.moved || state.target !== target) mark({ from: state.id, to: target });
      state.moved = skipClick.current = true;
      state.target = target;
      if (step) pan.current = requestAnimationFrame(() => {
        if (drag.current !== state) return;
        const before = node.scrollLeft;
        node.scrollLeft += step;
        if (node.scrollLeft !== before) update();
      });
    };
    update();
  }
  const List = vertical ? 'ul' : 'div', Row = vertical ? 'li' : 'div';
  const from = drop ? tabs.findIndex(tab => tab.tabId === drop.from) : -1;
  const perform = (action: WorkspaceAction, icon: IconName, data?: Record<string, string>) =>
    <button type="button" className="anchored-popover-item" disabled={action.disabled}
      onClick={() => { show(undefined); void run(action, data); }}><Icon name={icon} size={17} />{action.label}</button>;
  const field = searchable && <BrowserFilter ref={search} label={t('workspace:searchTabs')} enterKeyHint="go"
    value={filter} onChange={event => setFilter(event.currentTarget.value)} clear={clearSearch}
    submit={() => {
      if (tabs[0] && !tabs[0].select.disabled) void run(tabs[0].select);
    }} onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const rows = list.current?.querySelectorAll<HTMLButtonElement>('[data-tab-id] > button:first-child:enabled');
        if (rows?.length) rows[event.key === 'ArrowDown' ? 0 : rows.length - 1]?.focus();
      }
    }} />;
  const content = <>
    {searchable && !tabs.length && <EmptyState icon="search" title={t('home:noResults')} />}
    <List ref={(node: HTMLUListElement | HTMLDivElement | null) => { list.current = node; }}
      className={vertical ? 'space-tab-list' : 'browser-tabs'}
      role={vertical ? undefined : 'tablist'} aria-label={t('workspace:openTabs')}>
      {tabs.map((tab, index) => {
        const current = tab.tabId === active;
        const page = sites.get(tab.tabId);
        const draft = !page && (vertical || !current) && drafts?.get(tab.tabId)?.value.trim();
        const name = draft || tab.label;
        const location = vertical && page?.title?.trim() && page.title !== page.url ? page.url : undefined;
        const detail = draft ? tab.label : tab.statusLabel;
        const description = [tab.statusLabel, page?.url].filter(Boolean).join(' · ');
        const more = t('home:moreActions', { name });
        const closeLabel = tab.close.label + ' ' + name;
        return <Row key={tab.tabId} data-state={tab.status} data-selected={current} data-tab-id={tab.tabId}
          onFocus={() => remember(tab.tabId, index)}
          data-dragging={drop?.from === tab.tabId || undefined}
          data-drop={drop?.to === tab.tabId && from !== index ? from < index ? 'after' : 'before' : undefined}
          onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
          onAuxClick={event => { if (event.button === 1) { event.preventDefault(); close(tab); } }}
          onContextMenu={event => {
            if (!labels) return;
            event.preventDefault();
            openMenu(tab, event.currentTarget.querySelector('button')!,
              event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined);
          }}>
          <button type="button" title={[name, description].filter(Boolean).join('\n')}
            role={vertical ? undefined : 'tab'} aria-description={vertical ? page?.url : description || undefined}
            disabled={tab.select.disabled}
            aria-selected={vertical ? undefined : current} aria-current={vertical && current || undefined}
            aria-keyshortcuts={reorder ? vertical ? 'Alt+ArrowUp Alt+ArrowDown' :
              'Alt+Shift+ArrowLeft Alt+Shift+ArrowRight' : undefined}
            tabIndex={vertical || current ? 0 : -1} onKeyDown={event => key(event, tab, index)}
            onPointerDown={event => {
              skipClick.current = false;
              if (vertical || !reorder || event.button || !event.isPrimary || event.pointerType === 'touch') return;
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { id: tab.tabId, pointer: event.pointerId, x: event.clientX,
                scroll: list.current!.scrollLeft, moved: false, target: tab.tabId };
            }}
            onPointerMove={dragging}
            onPointerUp={event => {
              const state = drag.current;
              if (state?.moved && state.pointer === event.pointerId) move(tab, state.target, event.currentTarget);
            }}
            onLostPointerCapture={() => { drag.current = undefined; mark(undefined); }}
            onClick={event => { if (!skipClick.current || !event.detail) void run(tab.select); }}>
            {draft ? <Icon name="edit" size={16} /> :
              tab.tabId === chrome.preferences?.settingsId ? <Icon name="settings" size={16} /> :
              tab.status === 'sleeping' ? <Icon name="moon" size={15} /> :
              tab.status === 'crashed' ? <Icon name="warning" size={15} /> :
              tab.status === 'loading' ? <span className="tab-loading" aria-hidden="true" /> :
              <Icon name={vertical && current ? 'check' : page ? 'globe' : 'tabs'} size={16} />}
            {vertical ? <TabLabel name={name} detail={detail} location={location} /> :
              <span className="tab-label"><bdi>{name}</bdi></span>}
          </button>
          {vertical && labels && <button className="tab-more" type="button" aria-label={more} title={more}
            aria-description={description || undefined}
            aria-expanded={menu?.id === tab.tabId}
            {...menuButton((button, focus) => { trigger.current = button; show({ id: tab.tabId, focus }); })}>
            <Icon name="more" size={18} /></button>}
          {!tab.close.disabled && <button type="button" className="space-action" data-symbol="close" title={closeLabel}
            aria-label={closeLabel} onClick={() => close(tab)}><Icon name="close" size={18} /></button>}
        </Row>;
      })}
    </List>
    {menu && labels && item && <AnchoredPopover trigger={trigger} title={drafts?.get(item.tabId)?.value.trim() || item.label} point={menu.point} width={264}
      header={vertical && url ? <TabLabel name={item.label} location={url} /> : undefined}
      sheetOnCompact={vertical} centerCompact="short" menuFocus={menu.focus}
      className="record-actions tab-actions" hideHeader={!vertical} onClose={() => show(undefined)}>
      {chrome.newTab && perform(chrome.newTab, 'plus', { after: item.tabId })}
      {url && perform({ id: 'duplicateTab', label: labels.duplicate, payload: { tabId: item.tabId } }, 'tabs')}
      {url && chrome.linkMenu && perform(copyLink(url, chrome.linkMenu.copy), 'copy')}
      {reorder && <>
        <hr />
        {([-1, 1] as const).map(offset => {
          const target = tabs[menuIndex + offset];
          return <button key={offset} className="anchored-popover-item" type="button" disabled={!target}
            onClick={() => { if (target) move(item, target.tabId, trigger.current); }}>
            <Icon name={vertical ? offset < 0 ? 'up' : 'down' : offset < 0 ? 'back' : 'forward'} size={17} />
            {vertical ? t(offset < 0 ? 'workspace:moveUp' : 'workspace:moveDown') : offset < 0 ? labels.earlier : labels.later}
          </button>;
        })}
      </>}
      {(!item.close.disabled || chrome.reopenTab && !chrome.reopenTab.disabled) && <hr />}
      {!item.close.disabled && <button className="anchored-popover-item" type="button" onClick={() => close(item)}>
        <Icon name="close" size={17} />{item.close.label}
      </button>}
      {chrome.reopenTab && !chrome.reopenTab.disabled && perform(chrome.reopenTab, 'reopen')}
    </AnchoredPopover>}
  </>;
  return sheet ? sheet(content, field) : content;
}
