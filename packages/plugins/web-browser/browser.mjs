import { workspaceMessage } from '../localize.mjs';
import { browserMessages } from './labels.mjs';
import { controls } from './controls.mjs';
import { defaults, preference, updateStartPages } from './preferences.mjs';
import { subscriptions } from '../web-subscriptions.mjs';

const id = () => crypto.randomUUID().replace(/-/g, '');
const engines = {
  DuckDuckGo: 'https://duckduckgo.com/?q=',
  Google: 'https://www.google.com/search?q=',
  Bing: 'https://www.bing.com/search?q=',
  百度: 'https://www.baidu.com/s?wd=',
  搜狗: 'https://www.sogou.com/web?query=',
};

function simplified(tag) {
  try {
    const locale = new Intl.Locale(tag).maximize();
    return locale.language === 'zh' && locale.script === 'Hans';
  } catch { return false; }
}

function address(input, search, tr) {
  const value = input.trim();
  if (!value) throw workspaceMessage(tr('addressRequired'));
  const invalid = () => { throw workspaceMessage(tr('invalidAddress')); };
  if (value.length > 32768 || /[\u0000-\u001f\u007f\\]/.test(value)) invalid();
  const scheme = /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[^:/\s]+:\d+(?:[/?#]|$)/.test(value);
  const host = /^(?:localhost|[^\s/]+\.[^\s/]+|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#]\S*)?$/i.test(value);
  if (scheme || host || value.startsWith('//')) {
    if (scheme && !/^https?:\/\/[^/\s]/i.test(value)) invalid();
    const url = new URL(scheme ? value : value.startsWith('//') ? 'https:' + value : 'https://' + value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || !url.hostname ||
      url.hostname.includes('..') || url.hostname.startsWith('.')) invalid();
    return url.href;
  }
  if (/^(?:https?\b|localhost[:/]|[^\s/]+@|[^\s/]+\.[^\s/]+[:/]|[^\s/]+:\/\/|\/|\[.*\]:)/i.test(value)) invalid();
  return engines[search] + encodeURIComponent(value);
}

export async function openWorkspace(_values, context) {
  const tr = browserMessages(context.locale);
  const engine = context.webEngine;
  if (!engine) throw workspaceMessage(tr('engineRequired'));
  const filters = await subscriptions(context);
  let languages = await engine.browserLanguages?.();
  const chinese = () => simplified(languages?.tags[0] ?? context.locale);
  const defaultEngine = () => chinese() ? 'Bing' : 'DuckDuckGo';
  const choices = () => Object.keys(engines).filter(name => chinese() || simplified(context.locale) ||
    name === search || !['百度', '搜狗'].includes(name));
  let selectedEngine;
  let profiles = await engine.listProfiles();
  let activeProfileId = 'default', activeTabId, panel, editId, query = '', folder = '';
  let tabs = [], closedTabs = [], bookmarks = [], history = [], downloads = [], search = defaultEngine();
  let removed;
  let sites = [], cleared = false;
  let contextMenu, bookmarkTarget, bookmarkOrigin;
  let permissions = [];
  let layout = new Map();
  let performance, nextCheck = 0, lastActive, keepActive = [];
  const hardware = () => performance?.hardware ? preferences.hardware : undefined;
  const contentMode = url => layout.get(new URL(url).hostname) ??
    (preferences.siteVersion === 'auto' ? engine.defaultContentMode ?? 'desktop' : preferences.siteVersion);
  const agent = mode => preferences[mode + 'Agent'] || undefined;
  const openView = async url => {
    const mode = contentMode(url), userAgent = agent(mode);
    const hardwareAcceleration = hardware();
    const view = await engine.openTab({ profileId: activeProfileId, url, contentMode: mode, userAgent, hardwareAcceleration });
    return { ...view, agentOverride: userAgent, hardwareAcceleration };
  };
  let scripts, extensions, scriptSource;
  let disposed = false;
  const live = new Set();
  const initialized = new Set();
  let preferences = defaults;
  let bookmarkFolders = [];
  const current = () => tabs.find(t => t.tabId === activeTabId);
  const write = (name, data) => engine.setProfileValue(activeProfileId, name, JSON.stringify(data));
  const writeBookmarks = (items, folders = bookmarkFolders) => write('bookmarks', folders.length ? { items, folders } : items);
  const read = async (profile, name, fallback) => JSON.parse(await engine.getProfileValue(profile, name) ?? 'null') ?? fallback;
  const savedTab = ({ tabId, parentTabId, url, title, stack, cursor, settings }) =>
    ({ tabId, parentTabId, url, title, stack, cursor, settings });
  const pageId = () => current()?.settings ? current().parentTabId : activeTabId;
  const save = (ordered = tabs, recent = closedTabs) => write('session', {
    activeTabId, search: selectedEngine, tabs: ordered.map(savedTab), closedTabs: recent,
  });

  function show(next) {
    const restore = panel === 'edit' && next === bookmarkOrigin?.panel ? bookmarkOrigin : undefined;
    bookmarkOrigin = next === 'edit' && (panel === 'bookmarks' || panel === 'history') ? { panel, query, folder } : undefined;
    cleared = false;
    sites = [];
    contextMenu = bookmarkTarget = undefined;
    scriptSource = undefined;
    panel = next ?? (current()?.settings ? 'settings' : undefined);
    query = restore?.query ?? '';
    folder = restore?.folder ?? '';
    editId = undefined;
  }

  function offerScript(url) {
    if (!scripts || !url) return false;
    const link = new URL(url);
    if (link.protocol !== 'https:' || !/\.user\.js$/i.test(link.pathname)) return false;
    link.hash = '';
    show('scripts');
    scriptSource = link.href;
    return true;
  }

  async function attach(tab, url = tab.url) {
    const previous = tab.tabId;
    const opened = await openView(url);
    if (live.has(previous)) {
      try { await engine.closeTab(previous); }
      catch (reason) { await engine.closeTab(opened.tabId); throw reason; }
      live.delete(previous);
    }
    const title = tab.url === opened.url ? tab.title : '';
    Object.assign(tab, opened, { title, video: undefined, crashed: false, lastVisit: tab.lastObserved === opened.url ? tab.lastVisit : undefined,
      initial: true, direction: undefined, matches: undefined, finding: false, findPending: false });
    for (const child of tabs) if (child.parentTabId === previous) child.parentTabId = tab.tabId;
    for (const child of closedTabs) if (child.parentTabId === previous) child.parentTabId = tab.tabId;
    live.add(tab.tabId);
    activeTabId = tab.tabId;
  }

  async function activate(tab, nextPanel) {
    if (!tab) throw workspaceMessage(tr('tabClosed'));
    if (tab.url !== 'about:blank' && (!live.has(tab.tabId) || tab.crashed || tab.contentMode !== contentMode(tab.url) ||
        tab.agentOverride !== agent(tab.contentMode) || tab.hardwareAcceleration !== hardware())) await attach(tab);
    delete tab.idleSince;
    activeTabId = tab.tabId;
    show(nextPanel);
    await save();
  }

  async function switchProfile(profileId, openingLink = false) {
    const profile = profiles.find(p => p.profileId === profileId);
    if (engine.privateWindow && !profile?.ephemeral) throw workspaceMessage(tr('profileUnavailable'));
    if (!profile || profile.removalPending || (!profile.ephemeral && !profile.builtInDefault && !engine.namedProfiles)) throw workspaceMessage(tr('profileUnavailable'));
    const [session, items, visits, files, remembered, modes, stored] = await Promise.all([
      read(profileId, 'session', {}), read(profileId, 'bookmarks', []), read(profileId, 'history', []), read(profileId, 'downloads', []),
      read(profileId, 'permissions', []), read(profileId, 'site-modes', []), read(profileId, 'preferences', {}),
    ]);
    if (remembered.length) await engine.setSitePermissions(profileId, remembered);
    const installed = await engine.listUserscripts?.(profileId);
    const packages = profile.ephemeral ? undefined : await engine.webExtensions?.(profileId, { kind: 'list' });
    if (activeProfileId !== profileId) {
      await engine.hibernateInactiveProfiles(profileId);
      live.clear();
    }
    activeProfileId = profileId;
    preferences = { ...defaults, ...stored };
    if (preferences.startup === 'home') preferences = preference(preferences, 'startup', 'home', tr);
    keepActive = await read(profileId, 'keep-active', []);
    performance = await engine.browserPerformance?.({ energy: preferences.energy, preload: 'off' });
    nextCheck = 0;
    const fresh = !initialized.has(profileId) && preferences.startup !== 'restore';
    initialized.add(profileId);
    permissions = remembered;
    layout = new Map(modes.filter(([, mode]) => mode === 'mobile' || mode === 'desktop'));
    scripts = installed;
    extensions = packages;
    selectedEngine = Object.hasOwn(engines, session.search) ? session.search : undefined;
    search = selectedEngine ?? defaultEngine();
    bookmarks = Array.isArray(items) ? items : items.items;
    bookmarkFolders = Array.isArray(items) ? [] : items.folders;
    history = visits;
    removed = undefined;
    downloads = files;
    closedTabs = Array.isArray(session.closedTabs) ? session.closedTabs.slice(0, 20) : [];
    tabs = (fresh ? [] : session.tabs ?? []).map(t => ({ ...t, profileId, loading: false, canGoBack: false, canGoForward: false,
      adblockPaused: false, scriptsPaused: false }));
    if (fresh && !openingLink && !profile.ephemeral && preferences.startup === 'pages') {
      tabs = preferences.startPages.map(url => ({ tabId: id(), profileId, url, title: '', stack: [url], cursor: 0,
        loading: false, canGoBack: false, canGoForward: false, adblockPaused: false, scriptsPaused: false }));
    }
    activeTabId = fresh ? undefined : session.activeTabId;
    if (!current()) activeTabId = tabs[0]?.tabId;
    if (!tabs.length && !openingLink) insertBlank();
    show();
    const tab = current();
    if (fresh && !openingLink) await save();
    if (tab && tab.url !== 'about:blank') {
      try { await attach(tab); await save(); }
      catch (reason) { tab.crashed = true; show('tabs'); throw reason; }
    }
  }

  function linkedTitle(url, recordId) {
    if (!recordId) return '';
    const source = row => row.id === recordId && row.url === url;
    return (bookmarks.find(source) ?? history.find(source))?.title || '';
  }

  async function open(url, parentTabId, { background = false, duplicate, recordId } = {}) {
    const opened = await openView(url);
    live.add(opened.tabId);
    // Background views aren't polled until selected. Keep the title of the exact link the user opened.
    if (background && !opened.title) opened.title = linkedTitle(opened.url, recordId);
    const index = tabs.findIndex(tab => tab.tabId === parentTabId);
    let position = index === -1 ? tabs.length : index + 1;
    // Keep consecutive background links in click order without moving unrelated tabs.
    while (background && parentTabId && tabs[position]?.parentTabId === parentTabId && tabs[position].url !== 'about:blank') position++;
    // Copy only the URL history. The new view loads a single document, just like reopening a closed tab.
    const stack = duplicate ? duplicate.stack.slice() : [opened.url];
    let cursor = duplicate?.cursor ?? 0;
    if (stack[cursor] !== opened.url) stack.splice(++cursor, Infinity, opened.url);
    tabs.splice(position, 0, { ...opened, parentTabId, stack, cursor, initial: true });
    if (!background || !activeTabId) { activeTabId = opened.tabId; show(); }
    await save();
  }

  function insertBlank(after) {
    const index = tabs.findIndex(tab => tab.tabId === after);
    // The toolbar and Ctrl+T append. Only a tab's context menu specifies a neighbour.
    const parentTabId = after === undefined ? pageId() : tabs[index]?.settings ? tabs[index].parentTabId : after;
    const blank = { tabId: id(), parentTabId, profileId: activeProfileId, url: 'about:blank', title: '', stack: [], cursor: 0 };
    tabs.splice(index === -1 ? tabs.length : index + 1, 0, blank);
    activeTabId = blank.tabId;
  }

  async function newTab(after) {
    if (after !== undefined && !tabs.some(tab => tab.tabId === after)) throw workspaceMessage(tr('tabClosed'));
    insertBlank(after);
    show();
    await save();
  }

  async function reopen({ profileId, tabId, closedAt, keepTabId }, { all = false, background = false } = {}) {
    if (profileId !== undefined && profileId !== activeProfileId) throw workspaceMessage(tr('profileChanged'));
    const saved = tabId === undefined ? closedTabs[0] :
      closedTabs.find(item => item.tabId === tabId && item.closedAt === closedAt);
    if (!saved || background && saved.url === 'about:blank') return;
    // Reverse the closes in order, at the positions they occupied when closed.
    // Only the foreground tab needs a renderer. If opening it fails, leave
    // the recent list and the current tab strip untouched.
    const group = all ? closedTabs : [saved];
    const restored = group.map(item => ({ ...savedTab(item), profileId: activeProfileId,
      loading: false, adblockPaused: false, scriptsPaused: false }));
    const selected = restored[0];
    if (!background) {
      if (selected.url !== 'about:blank') await attach(selected);
      if (tabs.length === 1 && !tabs[0].settings && tabs[0].url === 'about:blank' &&
          !tabs[0].parentTabId && tabs[0].tabId !== keepTabId) tabs.pop();
    }
    for (let i = 0; i < restored.length; i++) {
      const tab = restored[i];
      if (tab.parentTabId === saved.tabId) tab.parentTabId = selected.tabId;
      tabs.splice(Math.min(group[i].index, tabs.length), 0, tab);
    }
    for (const tab of restored) if (!tabs.some(item => item.tabId === tab.parentTabId)) tab.parentTabId = undefined;
    clearClosedUndo();
    closedTabs = all ? [] : closedTabs.filter(item => item !== saved);
    if (!background) {
      activeTabId = selected.tabId;
      show();
    }
    await save();
  }

  // Document-start registrations belong to a renderer, including every
  // future navigation in that renderer. Retire background views as well
  // and restore their stacks lazily with the new profile configuration.
  async function restartRenderers() {
    const selected = current();
    for (const id of live) {
      await engine.closeTab(id);
      live.delete(id);
    }
    if (selected && selected.url !== 'about:blank') {
      try { await attach(selected); await save(); }
      catch (error) { selected.crashed = true; show('tabs'); throw error; }
    }
  }

  async function close(tabId) {
    const index = tabs.findIndex(t => t.tabId === tabId);
    if (index < 0) return;
    if (tabs.length === 1 && !engine.privateWindow && profiles.find(p => p.profileId === activeProfileId)?.ephemeral) {
      return act('exitPrivate', { profileId: activeProfileId });
    }
    if (tabs.length === 1 && !current()?.settings && current()?.url === 'about:blank') { show(); return; }
    if (live.has(tabId)) { await engine.closeTab(tabId); live.delete(tabId); }
    const [removed] = tabs.splice(index, 1);
    if (preferences.visits) {
      clearClosedUndo();
      closedTabs = [{ ...savedTab(removed), index, closedAt: Date.now() }, ...closedTabs.slice(0, 19)];
    }
    for (const tab of tabs) if (tab.parentTabId === tabId) tab.parentTabId = removed.parentTabId;
    if (tabId === activeTabId) {
      activeTabId = undefined;
      const opener = tabs.find(t => t.tabId === removed.parentTabId);
      const sibling = opener && !removed.settings && tabs[index]?.parentTabId === opener.tabId && tabs[index];
      const next = sibling || opener || tabs[index] || tabs[index - 1];
      if (next) return activate(next, panel === 'tabs' ? 'tabs' : undefined);
      insertBlank();
      show();
    }
    await save();
  }

  async function move(tab, distance) {
    const cursor = tab.cursor + distance;
    if (distance < 0 ? tab.canGoBack : tab.canGoForward) {
      await engine.controlTab(tab.tabId, distance < 0 ? 'back' : 'forward');
      tab.direction = distance;
    } else if (tab.stack[cursor]) {
      // A hibernated renderer has no native back-forward list. Recreate only the
      // selected entry so a restored stack does not submit forms or replay scripts.
      await attach(tab, tab.stack[cursor]);
      tab.cursor = cursor;
      await save();
    }
  }

  async function refresh() {
    const tab = current();
    if (!tab || !live.has(tab.tabId) || tab.crashed) return;
    const { view, popups, contextMenu: hit, scriptLink } = await engine.readTab(tab.tabId);
    if (tab.loading || tab.url !== view.url) nextCheck = 0;
    const wasRedirect = tab.initial;
    const changed = tab.url !== view.url || tab.title !== view.title;
    Object.assign(tab, view);
    if (tab.crashed) { show('recovery'); return; }
    if (tab.finding && (tab.loading || tab.lastObserved && tab.lastObserved !== tab.url)) {
      await clearFind(tab);
    } else if (tab.finding && tab.findPending && !panel) {
      await match(tab);
    }
    if (!tab.loading) {
      let moved = false;
      if (tab.stack[tab.cursor] !== tab.url) {
        const previous = tab.cursor + (tab.direction || 0);
        if (tab.direction && tab.stack[previous] === tab.url) tab.cursor = previous;
        else if (tab.initial && !view.canGoBack) {
          // A first document can be redirected before it commits. There is no preceding entry to visit.
          tab.stack[tab.cursor] = tab.url;
        } else {
          tab.stack.splice(tab.cursor + 1, Infinity, tab.url);
          tab.cursor++;
        }
        moved = true;
        tab.direction = undefined;
      }
      tab.initial = false;
      // A redirect on the first load must not produce an endless switch
      // between the site's mobile and desktop hostnames.
      if (moved && !wasRedirect && tab.contentMode !== contentMode(tab.url)) {
        await attach(tab);
        await save();
        return;
      }
      const last = history.find(item => item.id === tab.lastVisit);
      if (tab.lastObserved !== tab.url) {
        tab.lastObserved = tab.url;
        tab.lastVisit = undefined;
        if (preferences.visits) {
          tab.lastVisit = id();
          history.unshift({ id: tab.lastVisit, profileId: activeProfileId, url: tab.url, title: tab.title || tab.url, visitedAt: Date.now() });
          await write('history', history);
        }
      } else if (preferences.visits && last && tab.title && last.title !== tab.title) {
        last.title = tab.title;
        await write('history', history);
      }
      if (changed || moved || tab.needsSave) { await save(); tab.needsSave = false; }
    } else if (changed) tab.needsSave = true;
    if (panel === 'context' && (tab.loading || contextMenu && tab.url !== contextMenu.page)) show();
    if (!panel && offerScript(scriptLink)) return;
    if (hit && !panel && !popups.length) {
      show('context');
      contextMenu = { ...hit, page: tab.url };
    }
    if (!permissions.some(rule => rule.origin === new URL(tab.url).origin && !rule.popups)) {
      for (const url of popups) {
        if (!panel && offerScript(url)) return;
        if (!panel) await open(url, tab.tabId);
      }
    }
  }

  async function transfers(checkFiles = false) {
    const incoming = await engine.listDownloads(activeProfileId);
    let dirty = false;
    for (const item of incoming) {
      if (item.profileId !== activeProfileId) continue;
      const previous = downloads.find(row => row.id === item.id);
      if (previous?.status === 'missing' && item.status === 'completed') continue;
      if (!previous) {
        downloads.unshift({ ...item, startedAt: Date.now() });
        dirty = true;
      } else {
        if (previous.status !== item.status) dirty = true;
        Object.assign(previous, item);
      }
    }
    for (const item of downloads) {
      if (item.status === 'downloading' && !incoming.some(row => row.id === item.id)) {
        item.status = 'failed';
        dirty = true;
      }
    }
    if (checkFiles && engine.downloadFiles) {
      const completed = downloads.filter(row => row.status === 'completed' || row.status === 'missing');
      for (let offset = 0; offset < completed.length; offset += 128) {
        const batch = completed.slice(offset, offset + 128);
        const files = await engine.downloadFiles(activeProfileId, batch.map(row => row.id));
        for (const item of batch) {
          const file = files.find(row => row.id === item.id);
          const intact = file && file.fileName === item.fileName && file.receivedBytes === item.receivedBytes;
          const status = intact ? 'completed' : 'missing';
          const playableInClient = !!(intact && file.playableInClient);
          const readableInClient = !!(intact && file.readableInClient);
          if (item.status !== status || item.playableInClient !== playableInClient || item.readableInClient !== readableInClient) {
            Object.assign(item, { status, playableInClient, readableInClient });
            dirty = true;
          }
        }
      }
    }
    if (dirty) await write('downloads', downloads);
  }

  async function clearFind(tab) {
    if (!tab.crashed && live.has(tab.tabId)) await engine.controlTab(tab.tabId, 'clearMatches');
    tab.matches = undefined;
    tab.finding = false;
    tab.findPending = false;
  }

  async function match(tab, backwards = false) {
    tab.findPending = false;
    if (tab.lastFind) await engine.controlTab(tab.tabId, 'find', tab.lastFind, backwards);
    else { await engine.controlTab(tab.tabId, 'clearMatches'); tab.matches = undefined; }
  }

  function clearClosedUndo() {
    if (removed?.kind === 'closed') removed = undefined;
  }

  function rememberRemoval(kind, rows) {
    const now = Date.now();
    const previous = removed?.kind === kind && removed.until > now ? removed.rows : [];
    removed = { kind, token: id(), until: now + 6500, rows: [...previous, ...rows] };
  }

  async function act(action, data) {
    const tab = current();
    // Find belongs to the live document. Covering it or selecting a different tab
    // must not discard the current native match or repeat the search on return.
    if (tab?.finding && ['back', 'forward', 'reload', 'toggleFilter'].includes(action)) await clearFind(tab);
    switch (action) {
      case 'settings': {
        const existing = tabs.find(item => item.settings);
        if (!existing) {
          clearClosedUndo();
          closedTabs = closedTabs.filter(item => !item.settings);
          insertBlank(activeTabId);
          current().settings = true;
        } else if (existing !== tab) {
          existing.parentTabId = activeTabId;
          activeTabId = existing.tabId;
        }
        show();
        return save();
      }
      case 'startPages': {
        if (data.profileId !== activeProfileId || preferences.startup !== 'pages' ||
            profiles.find(item => item.profileId === activeProfileId)?.ephemeral) throw workspaceMessage(tr('profileChanged'));
        const next = updateStartPages(preferences, data, tabs, tr);
        await write('preferences', next);
        preferences = next;
        break;
      }
      case 'preference': {
        if (data.profileId !== activeProfileId) throw workspaceMessage(tr('profileChanged'));
        const next = preference(preferences, data.key, data.value, tr);
        await write('preferences', next);
        preferences = next;
        nextCheck = 0;
        break;
      }
      case 'keepActive': {
        if (!tab || data.tabId !== tab.tabId || data.site !== new URL(tab.url).hostname || !data.site) throw workspaceMessage(tr('siteChanged'));
        const next = keepActive.includes(data.site) ? keepActive.filter(site => site !== data.site) : [...keepActive, data.site];
        await write('keep-active', next);
        keepActive = next;
        break;
      }
      case 'home':
        if (preferences.home) return act('go', { address: preferences.home });
        if (tab?.url === 'about:blank' && !tab.settings) return show();
        return newTab();
      case 'videoShaders': {
        if (!tab || data.tabId !== tab.tabId || !tab.video || panel) throw workspaceMessage(tr('videoChanged'));
        const result = await engine.setFrameCaptureTarget(tab.tabId, tab.video.target ? 'none' : 'webgpu-canvas');
        tab.video = { status: result.protectedContentBypassed ? 'protected' : tab.video.status,
          target: result.active ? 'webgpu-canvas' : undefined };
        break;
      }
      case 'panel':
        if (data.name === 'new') return newTab(data.after);
        if (data.name === 'extensions' && !extensions) throw workspaceMessage(tr('extensionsUnavailable'));
        if (data.name === 'context' && !tab) throw workspaceMessage(tr('tabClosed'));
        if (data.name === 'downloads') await transfers(true);
        show(data.name);
        if (panel === 'privacy' && engine.dataRemoval?.siteScope === 'record') sites = await engine.listWebDataSites(activeProfileId);
        break;
      case 'clearSelection': {
        const { kinds, hours, profileId } = data;
        if (panel !== 'privacy' || profileId !== activeProfileId) throw workspaceMessage(tr('profileChanged'));
        const policy = engine.dataRemoval;
        if (!Array.isArray(kinds) || !kinds.length || kinds.length !== new Set(kinds).size ||
            (hours !== undefined && ![1, 24, 168, 672].includes(hours)) ||
            kinds.some(kind => !['history', 'downloads'].includes(kind) &&
              (!policy?.kinds.includes(kind) || (hours && !policy.recent.includes(kind))))) {
          throw workspaceMessage(tr('unknownAction'));
        }
        cleared = false;
        const native = kinds.filter(kind => kind !== 'history' && kind !== 'downloads');
        for (const kind of native.includes('all') ? ['all'] : native) {
          await engine.clearWebData(profileId, { kind, hours });
        }
        if (kinds.includes('downloads')) await act('clearDownloads', { hours });
        if (kinds.includes('history')) await act('clearVisits', { hours });
        if (native.length && policy.siteScope === 'record') sites = await engine.listWebDataSites(profileId);
        cleared = true;
        break;
      }
      case 'clearWebData': {
        if (panel !== 'privacy' || data.profileId !== activeProfileId) throw workspaceMessage(tr('profileChanged'));
        cleared = false;
        await engine.clearWebData(activeProfileId, { kind: data.kind, site: data.site, hours: data.hours });
        cleared = true;
        if (engine.dataRemoval.siteScope === 'record') sites = await engine.listWebDataSites(activeProfileId);
        break;
      }
      case 'permission': {
        if (panel !== 'permissions' || data.profileId !== activeProfileId) throw workspaceMessage(tr('profileChanged'));
        const { origin, name, allow } = data;
        const previous = permissions.find(rule => rule.origin === origin);
        if (!previous && (!tab || origin !== new URL(tab.url).origin)) throw workspaceMessage(tr('siteChanged'));
        const next = permissions.filter(rule => rule.origin !== origin);
        if (name !== 'reset') {
          if (!['popups', 'downloads'].includes(name) || typeof allow !== 'boolean') throw workspaceMessage(tr('invalidPermission'));
          const rule = { origin, popups: true, downloads: true, ...previous, [name]: allow };
          if (!rule.popups || !rule.downloads) next.push(rule);
        }
        await engine.setSitePermissions(activeProfileId, next);
        try { await write('permissions', next); }
        catch (reason) { await engine.setSitePermissions(activeProfileId, permissions); throw reason; }
        permissions = next;
        break;
      }
      case 'languages':
        if (!languages || !tab?.settings || !Array.isArray(data.tags)) throw workspaceMessage(tr('unknownAction'));
        languages = await engine.browserLanguages(data.tags);
        search = selectedEngine ?? defaultEngine();
        await filters?.languagesChanged();
        break;
      case 'subscription':
        if (!filters || panel !== 'filters') throw workspaceMessage(tr('filtersClosed'));
        await filters.update(data);
        break;
      case 'extension': {
        if (!extensions || panel !== 'extensions' || data.profileId !== activeProfileId) throw workspaceMessage(tr('extensionProfileChanged'));
        const { kind, id, tabId } = data;
        const item = extensions.find(entry => entry.id === id);
        if (kind !== 'install' && !item) throw workspaceMessage(tr('extensionRemoved'));
        if (kind === 'perform' && (!item.hasAction || !item.enabled || tab?.tabId !== tabId || !live.has(tabId))) {
          throw workspaceMessage(tr('extensionTabChanged'));
        }
        const previous = extensions.filter(pkg => pkg.enabled).map(pkg => pkg.id);
        extensions = await engine.webExtensions(activeProfileId, { kind, id, tabId });
        if (kind === 'perform') show();
        else if (JSON.stringify(previous) !== JSON.stringify(extensions.filter(pkg => pkg.enabled).map(pkg => pkg.id))) {
          await restartRenderers();
        }
        break;
      }
      case 'checkScript': {
        if (!scripts || panel !== 'scripts' || data.profileId !== activeProfileId) throw workspaceMessage(tr('scriptsChanged'));
        const script = scripts.find(item => item.id === data.id);
        if (!script?.sourceUrl || !offerScript(script.sourceUrl)) throw workspaceMessage(tr('scriptsChanged'));
        break;
      }
      case 'importedScript':
        if (!scripts || data.profileId !== activeProfileId) throw workspaceMessage(tr('scriptsChanged'));
        scripts = await engine.listUserscripts(activeProfileId);
        await restartRenderers();
        show('scripts');
        break;
      case 'editScript':
        if (!scripts || panel !== 'scripts' || data.profileId !== activeProfileId) throw workspaceMessage(tr('scriptsChanged'));
        show('scriptEditor');
        editId = data.id;
        break;
      case 'installScript':
      case 'enableScript':
      case 'removeScript':
        if (!scripts || data.profileId !== activeProfileId) throw workspaceMessage(tr('profileChanged'));
        if (action === 'installScript') {
          if (panel !== 'scriptEditor' || data.id !== editId) throw workspaceMessage(tr('scriptEditorChanged'));
          await engine.registerUserscript(activeProfileId, { id: editId, code: data.code });
        } else {
          if (panel !== 'scripts') throw workspaceMessage(tr('scriptsClosed'));
          if (action === 'enableScript') await engine.setUserscriptEnabled(activeProfileId, data.id, data.enabled);
          else await engine.removeUserscript(activeProfileId, data.id);
        }
        scripts = await engine.listUserscripts(activeProfileId);
        await restartRenderers();
        show('scripts');
        break;
      case 'togglePageScript': {
        const script = scripts?.find(item => item.id === data.id);
        if (!script || panel || !tab || data.profileId !== activeProfileId || data.tabId !== tab.tabId ||
            data.site !== new URL(tab.url).hostname || !tab.matchingScriptIds?.includes(data.id) ||
            tab.scriptsPaused || data.enabled !== !script.enabled) throw workspaceMessage(tr('scriptsChanged'));
        await engine.setUserscriptEnabled(activeProfileId, script.id, data.enabled);
        scripts = await engine.listUserscripts(activeProfileId);
        await restartRenderers();
        break;
      }
      case 'toggleScripts':
        if (!scripts || !tab || data.tabId !== tab.tabId || data.site !== new URL(tab.url).hostname) throw workspaceMessage(tr('siteChanged'));
        Object.assign(tab, await engine.setDomainShields(tab.tabId, { scriptsPaused: !tab.scriptsPaused }));
        scripts = await engine.listUserscripts(activeProfileId);
        await restartRenderers();
        break;
      case 'toggleFilter':
        if (!tab || data.tabId !== tab.tabId || data.site !== new URL(tab.url).hostname) throw workspaceMessage(tr('siteChanged'));
        Object.assign(tab, await engine.setDomainShields(tab.tabId, { adblockPaused: !tab.adblockPaused }));
        await engine.controlTab(tab.tabId, 'reload');
        break;
      case 'contentMode': {
        if (!tab || data.tabId !== tab.tabId || data.site !== new URL(tab.url).hostname ||
            !['desktop', 'mobile', 'auto'].includes(data.mode)) throw workspaceMessage(tr('siteChanged'));
        const previous = layout;
        layout = new Map(previous);
        if (data.mode === 'auto') layout.delete(data.site);
        else layout.set(data.site, data.mode);
        try {
          await write('site-modes', [...layout]);
          if (tab.contentMode !== contentMode(tab.url)) await attach(tab);
        } catch (reason) {
          layout = previous;
          await write('site-modes', [...layout]);
          throw reason;
        }
        show();
        await save();
        break;
      }
      case 'go': {
        const url = address(data.address, search, tr);
        if (offerScript(url)) break;
        if (!tab || data.newTab === true) return open(url, pageId());
        if (tab.finding) await clearFind(tab);
        if (tab.url === 'about:blank') {
          await attach(tab, url);
          delete tab.settings;
          tab.stack = [tab.url];
          tab.cursor = 0;
          show();
          return save();
        }
        if (tab.contentMode !== contentMode(url)) {
          await attach(tab, url);
          tab.stack.splice(tab.cursor + 1, Infinity, tab.url);
          tab.cursor++;
        } else {
          Object.assign(tab, await engine.navigateTab(tab.tabId, url));
          tab.initial = false;
        }
        tab.direction = undefined;
        show();
        await save();
        break;
      }
      case 'open':
        if (offerScript(data.url)) break;
        return open(data.url, pageId());
      case 'background':
        if (offerScript(data.url)) break;
        await open(data.url, pageId(), { background: true, recordId: data.recordId });
        if (panel === 'context') show();
        break;
      case 'private': {
        if (!engine.privateProfiles) throw workspaceMessage(tr('privateUnavailable'));
        const profile = await engine.ensureProfile(id(), { label: 'Private', ephemeral: true });
        profiles = await engine.listProfiles();
        await switchProfile(profile.profileId, true);
        return open(data.url);
      }
      case 'stop': return engine.controlTab(tab.tabId, 'stop');
      case 'select': return activate(tabs.find(t => t.tabId === data.tabId));
      case 'moveTab': {
        const from = tabs.findIndex(item => item.tabId === data.tabId);
        const to = tabs.findIndex(item => item.tabId === data.targetId);
        if (from < 0 || to < 0) throw workspaceMessage(tr('tabClosed'));
        if (from === to) return;
        const ordered = tabs.slice();
        ordered.splice(to, 0, ...ordered.splice(from, 1));
        await save(ordered);
        tabs = ordered;
        break;
      }
      case 'duplicateTab': {
        const original = tabs.find(item => item.tabId === data.tabId);
        if (!original || original.url === 'about:blank') throw workspaceMessage(tr('tabClosed'));
        return open(original.url, original.tabId, { duplicate: original });
      }
      case 'close': return close(data.tabId);
      case 'reopen': return reopen(data);
      case 'reopenBackground': return reopen(data, { background: true });
      case 'forgetClosed': {
        if (data.profileId !== activeProfileId) throw workspaceMessage(tr('profileChanged'));
        const index = closedTabs.findIndex(item => item.tabId === data.tabId && item.closedAt === data.closedAt);
        if (index < 0) break;
        const next = closedTabs.slice();
        const [row] = next.splice(index, 1);
        await save(tabs, next);
        closedTabs = next;
        rememberRemoval('closed', [{ row, index }]);
        break;
      }
      case 'reopenAll': return reopen(data, { all: true });
      case 'back': return move(tab, -1);
      case 'forward': return move(tab, 1);
      case 'reload':
        show();
        if (tab.crashed || !live.has(tab.tabId)) return activate(tab);
        return engine.controlTab(tab.tabId, 'reload');
      case 'find':
        if (!tab || tab.crashed || tab.url === 'about:blank' || data.tabId && data.tabId !== tab.tabId) break;
        if (panel) {
          show();
          if (tab.finding) break;
        }
        if (tab.finding) return clearFind(tab);
        tab.finding = true;
        if (tab.lastFind) await match(tab, !!data.backwards);
        break;
      case 'match': {
        const target = data.tabId ? tabs.find(item => item.tabId === data.tabId) : tab;
        if (!target?.finding) {
          if (data.tabId) break;
          throw workspaceMessage(tr('findBarClosed'));
        }
        if (data.text != null) target.lastFind = data.text;
        // A debounced edit can arrive just after the tab was covered. Defer it
        // until we have checked that the original document is still current.
        if (target !== tab || panel) target.findPending = true;
        else await match(target, !!data.backwards);
        break;
      }
      case 'searchEngine':
        if (!choices().includes(data.name)) throw workspaceMessage(tr('unknownProvider'));
        selectedEngine = search = data.name;
        await save();
        break;
      case 'profile':
        if (data.id !== activeProfileId) await switchProfile(data.id);
        else show();
        break;
      case 'exitPrivate': {
        if (engine.privateWindow || data.profileId !== activeProfileId ||
            !profiles.some(item => item.profileId === activeProfileId && item.ephemeral)) throw workspaceMessage(tr('profileChanged'));
        await switchProfile('default');
        try { await engine.deleteProfile(data.profileId); }
        finally { profiles = await engine.listProfiles(); }
        break;
      }
      case 'createProfile': {
        const label = data.label?.trim() || (data.ephemeral ? 'Private' : '');
        const profile = await engine.ensureProfile(id(), { label, ephemeral: !!data.ephemeral });
        profiles = await engine.listProfiles();
        await switchProfile(profile.profileId);
        break;
      }
      case 'deleteProfile':
        if (data.id === 'default') throw workspaceMessage(tr('defaultProfileProtected'));
        if (data.id === activeProfileId) await switchProfile('default');
        try { await engine.deleteProfile(data.id); }
        finally {
          profiles = await engine.listProfiles();
          show('profiles');
        }
        break;
      case 'filter': query = data.query.trim(); break;
      case 'folder': folder = data.name; break;
      case 'edit': {
        // A navigation may have finished while the toolbar command was queued.
        if (data.tabId && (tab?.tabId !== data.tabId || tab.url === 'about:blank' || tab.settings)) break;
        const url = data.tabId ? tab.url : data.url;
        show('edit');
        editId = data.tabId ? bookmarks.find(row => row.url === url)?.id : data.id;
        bookmarkTarget = { url, title: linkedTitle(url, data.recordId) };
        break;
      }
      case 'importBookmarks': {
        if (panel !== 'bookmarks' || activeProfileId !== data.profileId) throw workspaceMessage(tr('profileChanged'));
        const validPath = path => Array.isArray(path) && path.length <= 64 && path.every(part =>
          typeof part === 'string' && part.length > 0 && part.length <= 1024);
        const date = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000 ? value : Date.now();
        if (!Array.isArray(data.items) || !Array.isArray(data.folders) || data.items.length + data.folders.length > 50000) {
          throw workspaceMessage(tr('invalidBookmark'));
        }
        const existing = new Set(bookmarks.map(row => JSON.stringify([row.folderPath ?? (row.folder ? [row.folder] : []), row.url])));
        const known = new Set(bookmarkFolders.map(row => JSON.stringify(row.path)));
        const folders = [...bookmarkFolders], next = [...bookmarks];
        for (const { path, toolbar, createdAt, modifiedAt, importOrder } of data.folders) {
          if (!validPath(path) || !path.length) throw workspaceMessage(tr('invalidBookmark'));
          const key = JSON.stringify(path);
          if (known.has(key)) continue;
          known.add(key);
          folders.push({ path, toolbar: path.length === 1 && toolbar === true, importOrder: Number(importOrder) || 0,
            createdAt: date(createdAt), modifiedAt: date(modifiedAt) });
        }
        for (const { path, title, url, createdAt, importOrder } of data.items) {
          if (!validPath(path) || typeof title !== 'string' || !title.trim() || title.length > 4096 ||
              typeof url !== 'string' || url.length > 32768 || !URL.canParse(url)) throw workspaceMessage(tr('invalidBookmark'));
          const target = new URL(url);
          if (!/^https?:$/.test(target.protocol) || target.username || target.password) throw workspaceMessage(tr('invalidBookmark'));
          const key = JSON.stringify([path, target.href]);
          if (existing.has(key)) continue;
          existing.add(key);
          next.push({ id: id(), profileId: activeProfileId, title, url: target.href, createdAt: date(createdAt),
            importOrder: Number(importOrder) || 0, folderPath: path, folder: path.join(' / ') || undefined });
        }
        await writeBookmarks(next, folders);
        if (removed?.kind === 'bookmarks') removed = undefined;
        bookmarks = next;
        bookmarkFolders = folders;
        query = folder = '';
        break;
      }
      case 'bookmark': {
        const item = bookmarks.find(b => b.id === editId);
        const title = data.title.trim();
        let parsed;
        try { parsed = new URL(data.url); }
        catch { throw workspaceMessage(tr('invalidBookmark')); }
        if (!title || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) throw workspaceMessage(tr('invalidBookmark'));
        const name = data.folder?.trim() || undefined;
        // Reuse imported paths, including empty folders. A literal slash in a new name isn't a separator.
        const folderPath = item?.folder === name ? item?.folderPath : name ?
          bookmarkFolders.find(row => row.path.join(' / ') === name)?.path ??
          bookmarks.find(row => row.folder === name && row.folderPath)?.folderPath : undefined;
        const values = { title, url: parsed.href, folder: name, folderPath };
        const next = item ? bookmarks.map(row => row === item ? { ...row, ...values } : row) :
          [{ id: id(), profileId: activeProfileId, createdAt: Date.now(), ...values }, ...bookmarks];
        await writeBookmarks(next);
        if (removed?.kind === 'bookmarks') removed = undefined;
        bookmarks = next;
        show(bookmarkOrigin?.panel);
        if (folder && !bookmarks.some(row => row.folder === folder)) folder = '';
        break;
      }
      case 'removeBookmark': {
        const index = bookmarks.findIndex(item => item.id === data.id);
        if (index < 0) break;
        const next = bookmarks.slice();
        const [row] = next.splice(index, 1);
        await writeBookmarks(next);
        bookmarks = next;
        rememberRemoval('bookmarks', [{ row, index }]);
        if (panel === 'edit' && editId === data.id) show(bookmarkOrigin?.panel);
        if (folder && !bookmarks.some(row => row.folder === folder)) folder = '';
        break;
      }
      case 'removeVisit': {
        const row = history.find(item => item.id === data.id);
        if (!row) break;
        const dropped = history.filter(item => data.suggestion ? item.url === row.url : item.id === row.id);
        const next = history.filter(item => !dropped.includes(item));
        await write('history', next);
        history = next;
        rememberRemoval('history', dropped);
        break;
      }
      case 'undoClosed':
      case 'undoBookmarks':
      case 'undoVisits': {
        if (!removed || removed.token !== data.token || removed.until <= Date.now()) break;
        if (removed.kind === 'bookmarks' || removed.kind === 'closed') {
          const closed = removed.kind === 'closed';
          if (action !== (closed ? 'undoClosed' : 'undoBookmarks')) break;
          // Each index refers to the list immediately before that deletion.
          const next = (closed ? closedTabs : bookmarks).slice();
          for (const { row, index } of removed.rows.slice().reverse()) next.splice(index, 0, row);
          if (closed) {
            await save(tabs, next);
            closedTabs = next;
          } else {
            await writeBookmarks(next);
            bookmarks = next;
          }
        } else {
          if (action !== 'undoVisits') break;
          const next = [...history, ...removed.rows].sort((a, b) => b.visitedAt - a.visitedAt);
          await write('history', next);
          history = next;
        }
        removed = undefined;
        break;
      }
      case 'forgetDownload': {
        const item = downloads.find(row => row.id === data.id);
        if (!item || item.status === 'downloading') throw workspaceMessage(tr('downloadUnavailable'));
        await engine.forgetDownload(activeProfileId, item.id);
        downloads = downloads.filter(row => row !== item);
        await write('downloads', downloads);
        break;
      }
      case 'clearDownloads': {
        const since = data.hours ? Date.now() - data.hours * 3600000 : 0;
        const remove = item => item.status !== 'downloading' && (!since || item.startedAt >= since);
        for (const item of downloads) if (remove(item)) await engine.forgetDownload(activeProfileId, item.id);
        downloads = downloads.filter(item => !remove(item));
        await write('downloads', downloads);
        break;
      }
      case 'clearVisits': {
        if (removed?.kind === 'history') removed = undefined;
        clearClosedUndo();
        const since = data.hours ? Date.now() - data.hours * 3600000 : 0;
        history = history.filter(item => item.visitedAt < since || (data.site && new URL(item.url).hostname !== data.site));
        closedTabs = closedTabs.filter(item => item.closedAt < since || (data.site &&
          ![item.url, ...item.stack].some(url => new URL(url).hostname === data.site)));
        await write('history', history);
        await save();
        break;
      }
      default: throw workspaceMessage(tr('unknownAction'));
    }
  }

  async function maintainTabs() {
    if (!performance) return;
    const now = Date.now(), active = current();
    if (active) delete active.idleSince;
    for (const tab of tabs) {
      if (tab !== active && live.has(tab.tabId)) tab.idleSince ??= now;
    }
    if (lastActive === activeTabId && nextCheck > now) return;
    lastActive = activeTabId;
    nextCheck = now + 15000;
    performance = await engine.browserPerformance({ energy: preferences.energy, preload: preferences.preload,
      activeTab: live.has(activeTabId) && !active?.crashed && !active?.loading ? activeTabId : undefined });
    const minutes = { moderate: 60, balanced: 30, maximum: 5 }[preferences.memory];
    if (!minutes || downloads.some(item => item.status === 'downloading')) return;
    const threshold = now - minutes * 60000;
    // The native find cursor belongs to this document. Opening a replacement
    // renderer can only repeat the query from the first match.
    const eligible = tabs.filter(item => item !== active && live.has(item.tabId) && !item.crashed && !item.finding &&
      item.idleSince <= threshold && !keepActive.includes(new URL(item.url).hostname));
    const oldest = eligible.sort((a, b) => a.idleSince - b.idleSince)[0];
    if (!oldest) return;
    // Close only a known idle renderer. Its navigation stack, tab position
    // and parent survive and it never appears in Recently closed.
    const id = oldest.tabId;
    if (!await engine.canSleepTab(id, oldest.url) || id === activeTabId || !live.has(id)) {
      oldest.idleSince = now;
      return;
    }
    await engine.closeTab(id);
    live.delete(id);
    oldest.loading = false;
    delete oldest.idleSince;
  }

  function snapshot() {
    if (removed && removed.until <= Date.now()) removed = undefined;
    const active = current();
    const finding = !!active?.finding && !panel;
    const findText = finding ? active.lastFind ?? '' : '';
    const state = { activeProfileId, profiles, activeTabId, bookmarks, bookmarkFolders, history, downloads, searchQuery: query,
      tabs: tabs.map(t => ({ tabId: t.tabId, parentTabId: t.parentTabId, profileId: t.profileId, url: t.url, title: t.title,
        loading: t.loading, contentMode: t.contentMode ?? contentMode(t.url), sleeping: t.url !== 'about:blank' && !live.has(t.tabId), matches: t.matches, activeScriptCount: t.activeScriptCount,
        canGoBack: t.canGoBack || t.cursor > 0, canGoForward: t.canGoForward || t.cursor + 1 < t.stack.length,
        adblockPaused: t.adblockPaused, scriptsPaused: t.scriptsPaused, certificateWarning: t.certificateWarning,
        crashed: t.crashed, video: t.video })) };
    return { ...state, controls: controls(state, { tr, panel, query, folder, editId, bookmarkOrigin: bookmarkOrigin?.panel, finding, findText, search, closedTabs,
      undoToken: removed?.token, undoKind: removed?.kind,
      matchingScripts: scripts?.filter(item => current()?.matchingScriptIds?.includes(item.id)),
      preferences, languages, userAgents: engine.userAgents, settingsId: tabs.find(item => item.settings)?.tabId,
      performance, keepActive, hasWebPages: tabs.some(item => item.url !== 'about:blank'),
      ephemeral: profiles.find(item => item.profileId === activeProfileId)?.ephemeral,
      layoutOverride: current() && layout.has(new URL(current().url).hostname),
      engines: choices(), namedProfiles: engine.namedProfiles && !engine.privateWindow, privateProfiles: engine.privateProfiles,
      privateWindow: engine.privateWindow,
      downloadTargets: engine.downloadTargets, removal: engine.dataRemoval, sites, cleared, contextMenu, bookmarkTarget, permissions, scripts, extensions, scriptSource,
      filters: filters?.snapshot(), locale: context.locale, formatLocale: context.formatLocale, hourCycle: context.hourCycle }) };
  }

  if (engine.privateWindow) {
    const profile = await engine.ensureProfile(id(), { ephemeral: true, label: tr('private') });
    profiles = [profile];
    await switchProfile(profile.profileId);
  } else await switchProfile('default');
  return {
    async getSnapshot() {
      if (disposed) throw workspaceMessage(tr('workspaceClosed'));
      filters?.tick();
      await refresh();
      if (tabs.length || downloads.length) await transfers();
      await maintainTabs();
      return snapshot();
    },
    async executeAction(action, data = {}) {
      if (disposed) throw workspaceMessage(tr('workspaceClosed'));
      await act(action, data);
      return snapshot();
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      filters?.close();
      await Promise.all([...live].map(tabId => engine.closeTab(tabId)));
      live.clear();
    },
  };
}
