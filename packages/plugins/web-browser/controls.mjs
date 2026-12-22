import { matchesBrowserRecord as match, readableBrowserPath } from '../../plugin-sdk/src/browser-address.ts';
import { localTimestamp } from '../localize.mjs';
import { subscriptionPanel } from '../web-subscriptions.mjs';
import { browserPreferences } from './preferences.mjs';

const button = (id, label, payload, extra) => ({ id, label, payload, ...extra });
const field = (name, label, value = '', required = true, focus = false) => ({ name, label, value, required, focus });
const form = (key, fields, submit) => ({ key, fields, submit });
const section = (name, label) => button('panel', label, { name });
function downloadSite(url) {
  try {
    const site = new URL(url.replace(/^blob:/i, ''));
    if (site.protocol === 'https:' || site.protocol === 'http:') return site;
  } catch { /* A local download may not have a source site. */ }
}

export function controls(state, ui) {
  const tr = ui.tr;
  const open = url => button('go', tr('open'), { address: url });
  const profileName = item => item.builtInDefault ? tr('default') : item.ephemeral ? tr('private') : item.label;
  const { activeTabId, tabs, profiles, bookmarks, history, downloads, activeProfileId } = state;
  const selected = tabs.find(item => item.tabId === activeTabId);
  const tab = selected?.url === 'about:blank' ? undefined : selected;
  const tabLabel = item => {
    if (item.tabId === ui.settingsId) return tr('settings');
    if (item.url === 'about:blank') return tr('newTab');
    if (item.title?.trim() && item.title !== item.url) return item.title;
    const url = new URL(item.url);
    return url.host + (url.pathname === '/' ? '' : readableBrowserPath(url.pathname));
  };
  // Only the foreground view is polled. A background load flag may be stale.
  const isLoading = item => item.tabId === activeTabId && item.loading;
  const tabState = item => item.crashed ? tr('unresponsive') : item.sleeping ? tr('sleeping') : isLoading(item) ? tr('loading') : undefined;
  const profile = profiles.find(item => item.profileId === activeProfileId);
  const panel = ui.panel || (!tab ? 'new' : undefined);
  const blank = !tab && activeTabId !== ui.settingsId || panel === 'new';
  const site = tab && new URL(tab.url).hostname;
  const saved = bookmarks.find(row => row.url === tab?.url);
  const removeBookmark = row => button('removeBookmark', tr('remove'), { id: row.id });
  const meta = new URL(tab?.url ?? 'about:blank');
  const back = button('back', tr('back'), {}, { icon: 'back', disabled: !tab?.canGoBack });
  const forward = button('forward', tr('forward'), {}, { icon: 'forward', disabled: !tab?.canGoForward });
  const reload = tab?.loading ? button('stop', tr('stopLoading'), {}, { icon: 'stop' }) :
    button('reload', tr('reload'), {}, { icon: 'reload', disabled: !tab });
  const close = selected && button('close', tr('closeTab'), { tabId: selected.tabId }, { icon: 'close' });
  const closeFind = tab && button('find', tr('closeFindBar'), { tabId: tab.tabId }, { icon: 'close' });
  const backAction = panel === 'settings' ? close : panel ? (panel === 'scriptEditor' ? section('scripts', tr('cancel')) :
    panel === 'edit' && ui.bookmarkOrigin ? section(ui.bookmarkOrigin, tr(ui.bookmarkOrigin === 'history' ? 'history' : 'backToBookmarks')) :
    tab && !tab.crashed ? section(undefined, tr('returnToPage')) : panel !== 'new' && panel !== 'recovery' ?
      section(tab?.crashed ? 'recovery' : undefined, tr('back')) : blank && selected && tabs.length > 1 ? close : undefined) :
    ui.finding ? closeFind : tab?.canGoBack ? back : tab?.parentTabId ? close : undefined;
  const tabsAction = { ...section('tabs', tr('tabCount', { count: tabs.length.toLocaleString(ui.formatLocale ?? ui.locale) })), icon: 'tabs', badge: tabs.length };
  const bookmark = tab && button('edit', saved ? tr('editBookmark') : tr('savePage'), { tabId: tab.tabId },
    { icon: saved ? 'bookmark-filled' : 'bookmark', pressed: !!saved, shortcut: 'Ctrl+D' });
  const scriptCount = tab?.activeScriptCount ?? 0;
  const profileTitle = label => profile.builtInDefault ? label : label + ' · ' + profileName(profile);
  const profileAction = ui.privateWindow ? button('exitPrivate', tr('exitPrivate'), { profileId: activeProfileId }, { icon: 'incognito' }) :
    { ...section('profiles', profileTitle(tr('profiles'))), icon: profile.ephemeral ? 'incognito' : 'user' };
  const scriptToggle = tab && ui.matchingScripts?.length ? button('pageScripts', tr('pageScripts'), {},
    { icon: 'script', badge: scriptCount || undefined }) : undefined;
  const scriptMenu = scriptToggle && {
    title: site,
    master: button('toggleScripts', tr('allowSiteScripts'), { tabId: tab.tabId, site },
      { input: 'switch', pressed: !tab.scriptsPaused, icon: 'script' }),
    items: ui.matchingScripts.map(({ id, name, enabled }) => button('togglePageScript', name,
      { profileId: activeProfileId, tabId: tab.tabId, site, id, enabled: !enabled },
      { input: 'switch', pressed: enabled, disabled: tab.scriptsPaused })),
    manage: { ...section('scripts', tr('manageScripts')), icon: 'settings' },
  };
  const filterToggle = tab && !!ui.filters?.count && button('toggleFilter', tr('blockSiteAds'),
    { tabId: tab.tabId, site }, { icon: tab.adblockPaused ? 'shield-off' : 'shield', input: 'switch', pressed: !tab.adblockPaused });
  const find = tab && !tab.crashed ? button('find', tr('findInPage'), {}, { icon: 'find', pressed: ui.finding, shortcut: 'Ctrl+F' }) : undefined;
  const shader = tab?.video && (tab.video.status === 'protected' || tab.video.spatial) ? button('videoShaders',
    tab.video.status === 'protected' ? tr('protectedVideo') : tr('videoShadersAndHeadset'), { tabId: tab.tabId }, {
      icon: 'shader', pressed: !!tab.video.target, disabled: tab.video.status !== 'available' && !tab.video.spatial,
      disabledReason: tab.video.status === 'protected' ? tr('protectedVideoHint') : undefined,
    }) : undefined;
  const siteActions = [filterToggle, scriptToggle].filter(Boolean);
  const mobile = tab?.contentMode === 'mobile';
  const layouts = !tab || tab.crashed ? [] : [
    button('contentMode', mobile ? tr('requestDesktop') : tr('requestMobile'),
      { tabId: tab.tabId, site, mode: mobile ? 'desktop' : 'mobile' }, { icon: mobile ? 'desktop' : 'mobile' }),
    ui.layoutOverride && button('contentMode', tr(ui.preferences.siteVersion === 'auto' ? 'deviceDefault' : 'browserDefault'),
      { tabId: tab.tabId, site, mode: 'auto' }, { icon: 'reload' }),
    ui.performance && ui.preferences.memory !== 'off' && button('keepActive', tr('keepActive'),
      { tabId: tab.tabId, site }, { icon: 'moon', input: 'switch', pressed: ui.keepActive.includes(site) }),
  ].filter(Boolean);
  const newTab = { ...section('new', tr('newTab')), icon: 'plus', shortcut: 'Ctrl+T' };
  const reopenTab = button('reopen', tr('reopenTab'), { profileId: activeProfileId },
    { icon: 'reopen', disabled: !ui.closedTabs.length, shortcut: 'Ctrl+Shift+T' });
  const recentlyClosed = ui.closedTabs.length ? {
    title: tr('recentlyClosed'),
    items: ui.closedTabs.map(item => {
      const { tabId, closedAt, url, settings } = item;
      const site = url !== 'about:blank' ? new URL(url).host : undefined;
      const label = settings ? tr('settings') : !site ? tr('newTab') : item.title?.trim() && item.title !== url ? item.title : site;
      return { key: tabId, site: site === label ? undefined : site, url: site ? url : undefined,
        remove: button('forgetClosed', tr('removeFromList'), { profileId: activeProfileId, tabId, closedAt }),
        restore: button('reopen', label, { profileId: activeProfileId, tabId, closedAt },
          { icon: settings ? 'settings' : site ? 'globe' : 'plus' }) };
    }),
    restoreAll: ui.closedTabs.length > 1 ? button('reopenAll', tr('restoreAll', {
      count: ui.closedTabs.length.toLocaleString(ui.formatLocale ?? ui.locale),
    }), { profileId: activeProfileId }, { icon: 'tabs' }) : undefined,
  } : undefined;
  const engines = ui.engines.map(name => button('searchEngine', name, { name }, { pressed: name === ui.search, input: 'radio' }));
  const activeDownloads = downloads.filter(item => item.status === 'downloading').length;
  const downloadShortcut = { ...section('downloads', tr('downloads')), icon: 'download',
    badge: activeDownloads ? activeDownloads.toLocaleString(ui.formatLocale ?? ui.locale) : undefined };
  const downloadsAction = { ...downloadShortcut, shortcut: 'Ctrl+J',
    label: downloads.length && !activeDownloads ? tr('downloads') + ' (' + downloads.length.toLocaleString(ui.formatLocale ?? ui.locale) + ')' : tr('downloads') };
  const manage = [
    ui.filters && { ...section('filters', tr('adBlocking')), icon: 'shield' },
    ui.scripts && { ...section('scripts', tr('scripts')), icon: 'script' },
    ui.extensions && { ...section('extensions', tr('extensions')), icon: 'external' },
    { ...section('permissions', tr('sitePermissions')), icon: 'lock' },
    { ...section('privacy', tr('clearBrowsingData')), icon: 'trash', shortcut: 'Ctrl+Shift+Delete' },
  ].filter(Boolean);
  const settings = button('settings', tr('settings'), {}, { icon: 'settings', shortcut: 'Ctrl+,' });
  const preferences = browserPreferences(ui, tr, activeProfileId, engines, [...manage, profileAction, downloadsAction]);
  const bookmarksAction = { ...section('bookmarks', tr('bookmarks')), icon: 'bookmark', shortcut: 'Ctrl+Shift+O' };
  const startPage = blank ? {
    title: profile.ephemeral ? tr('privateTab') : tr('newTab'),
    shortcuts: ui.preferences.shortcuts ? [
      { ...section('bookmarks', tr('bookmarks')), icon: 'bookmark' },
      { ...section('history', tr('history')), icon: 'history' },
      downloadShortcut,
    ] : [],
  } : undefined;
  const chrome = {
    mode: 'browser', title: tr('browser'), contentMode: tab?.contentMode || 'auto', savingPower: ui.performance?.saving,
    preferences: { ...preferences, bookmarks: bookmarksAction },
    omnibox: {
      displayHost: blank ? '' : meta.host, fullUrl: blank ? '' : tab?.url ?? '', loading: !!tab?.loading,
      security: blank ? 'blank' : meta.protocol === 'https:' ? 'https' : 'http', bookmarked: !!saved,
      shieldState: !filterToggle ? 'unavailable' : tab.adblockPaused ? 'paused' : 'active',
      activeScriptCount: scriptCount, searchEngine: ui.search,
      engines,
    },
    primaryActions: [back, forward, reload, tabsAction],
    overflowSections: [
      { label: tr('browse'), actions: [newTab, reopenTab,
        ui.privateProfiles && !profile.ephemeral && button('createProfile', tr('newPrivateProfile'), { ephemeral: true }, { icon: 'incognito', shortcut: 'Ctrl+Shift+N' }),
        profile.ephemeral && button('exitPrivate', tr('exitPrivate'), { profileId: activeProfileId }, { icon: 'incognito', shortcut: 'Ctrl+Shift+W' }),
      ].filter(Boolean) },
      { label: tr('bookmarks'), actions: [bookmark, bookmarksAction, preferences.bar,
        { ...section('history', tr('history')), icon: 'history', shortcut: 'Ctrl+H' }, downloadsAction].filter(Boolean) },
      { label: tr('page'), actions: [find, shader, ...layouts, tab && { ...section('context', tr('pageActions')), icon: 'external' }].filter(Boolean) },
      { label: tr('manage'), actions: manage },
      { label: tr('settings'), actions: ui.privateWindow ? [settings] : [profileAction, settings] },
    ],
    tabs: tabs.map(item => ({ tabId: item.tabId, label: tabLabel(item), depth: 0, statusLabel: tabState(item),
      status: item.crashed ? 'crashed' : item.sleeping ? 'sleeping' : isLoading(item) ? 'loading' : item.tabId === activeTabId ? 'active' : 'ready',
      select: button('select', item.crashed ? tr('restore') : tr('view'), { tabId: item.tabId }, { pressed: item.tabId === activeTabId }),
      close: button('close', tr('closeTab'), { tabId: item.tabId }, { icon: 'close', disabled: !profile.ephemeral && !tab && !ui.settingsId && tabs.length === 1 }) })),
    find, bookmark, siteActions, scriptMenu, profile: ui.privateWindow ? undefined : profile.builtInDefault ? profileAction : { ...profileAction, label: profileName(profile) },
    newTab, reopenTab, recentlyClosed, back: backAction, startPage,
    tabMenu: { duplicate: tr('duplicateTab'), earlier: tr('moveTabEarlier'), later: tr('moveTabLater') },
    linkMenu: { background: tr('openBackground'), copy: tr('copyAddress'), edit: tr('editBookmark'),
      bookmark: tr('bookmark'), remove: tr('remove'), removeHistory: tr('removeHistory'), delete: tr('delete') },
    historyUndo: ui.undoKind === 'history' ? { message: tr('historyRemoved'), action: button('undoVisits', tr('undo'), { token: ui.undoToken }) } : undefined,
    bookmarkUndo: ui.undoKind === 'bookmarks' ? { message: tr('bookmarkRemoved'), action: button('undoBookmarks', tr('undo'), { token: ui.undoToken }) } : undefined,
    closedTabUndo: ui.undoKind === 'closed' ? { title: tr('recentlyClosed'), message: tr('closedTabRemoved'),
      action: button('undoClosed', tr('undo'), { token: ui.undoToken }) } : undefined,
    mediaAccessory: shader && { status: tab.video.status, shaderActive: !!tab.video.target, spatialCaptureAvailable: !!tab.video.spatial, action: shader },
    activeSheet: ({ context: 'context-menu', filters: 'shields', edit: 'bookmark-editor', scriptEditor: 'script-editor' })[panel] ?? panel,
    findBar: tab && { open: ui.finding, query: ui.findText, result: tab.matches?.query === ui.findText ? tab.matches : undefined,
      previous: button('match', tr('previousMatch'), { tabId: tab.tabId, backwards: true }, { disabled: !ui.findText, icon: 'back' }),
      close: closeFind },
  };
  const result = {
    chrome,
    leading: [
      button('back', tr('back'), {}, { disabled: !tab?.canGoBack || !!panel }),
      button('forward', tr('forward'), {}, { disabled: !tab?.canGoForward || !!panel }),
      button('reload', tr('reload'), {}, { disabled: !tab || !!panel }),
      ...(tab && !panel && ui.filters?.count ? [button('toggleFilter', tab.adblockPaused ? tr('resumeBlocking') : tr('pauseBlocking'),
        { tabId: tab.tabId, site }, { pressed: tab.adblockPaused })] : []),
      ...(tab && !panel && ui.scripts?.some(item => item.enabled) ? [button('toggleScripts', tab.scriptsPaused ? tr('resumeScripts') : tr('pauseScripts'),
        { tabId: tab.tabId, site }, { pressed: tab.scriptsPaused })] : []),
    ],
    primary: form(blank ? 'new-' + (activeTabId ?? activeProfileId) : 'url-' + tab?.tabId,
      [field('address', tr('addressPlaceholder'), blank ? '' : tab?.url, true, blank)], button('go', tr('go'))),
    actions: [
      ...(shader && !panel ? [shader] : []),
      section('new', tr('newTab')), section('tabs', tr('tabCount', { count: tabs.length.toLocaleString(ui.formatLocale ?? ui.locale) })),
      ...(bookmark ? [bookmark] : []),
      section('bookmarks', tr('bookmarks')), section('history', tr('history')),
      downloadsAction,
      ...(tab && !panel ? [button('find', tr('find'), {}, { pressed: ui.finding })] : []),
      ...(tab && !panel ? [section('context', tr('page'))] : []),
      ...(ui.filters ? [section('filters', tr('adBlocking'))] : []),
      ...(ui.scripts ? [section('scripts', tr('scripts'))] : []),
      ...(ui.extensions ? [section('extensions', tr('extensions'))] : []),
      profileAction,
    ],
  };
  if (ui.finding && !panel) {
    result.tools = form('find-' + tab.tabId, [field('text', tr('findInPage'), ui.findText, true, true)],
      button('match', tr('next'), { tabId: tab.tabId }));
    result.actions.push(button('match', tr('previous'), { tabId: tab.tabId, backwards: true }, { disabled: !ui.findText }));
  }
  if (!panel) return result;
  const editing = panel === 'edit' || panel === 'scriptEditor';
  const actions = tab && !tab.crashed && !editing ? [section(undefined, tr('returnToPage'))] : [];
  const forms = [], rows = [];
  let title = '', empty, scriptImport, bookmarkImport, removal;
  if (panel === 'history' || panel === 'profiles') actions.push(section('privacy', tr('clearBrowsingData')));
  if (['context', 'profiles', 'privacy'].includes(panel)) actions.push(section('permissions', tr('sitePermissions')));
  if (panel === 'history' || panel === 'bookmarks' || panel === 'downloads') {
    const placeholder = panel === 'downloads' ? tr('downloadFilterPlaceholder') : tr('filterPlaceholder');
    forms.push(form('filter-' + panel, [field('query', placeholder, ui.query, false)], button('filter', tr('filter'))));
  }
  switch (panel) {
    case 'settings':
      title = tr('settings');
      break;
    case 'new':
      title = startPage.title;
      actions.push(...startPage.shortcuts);
      if (ui.preferences.newTabBookmarks) for (const row of bookmarks.slice(0, 10)) rows.push({ key: row.id, title: row.title, detail: row.url, actions: [open(row.url)] });
      empty = tr('searchHint', { engine: ui.search });
      break;
    case 'recovery':
      title = tr('unresponsive');
      actions.push(button('reload', tr('restorePage')), close, tabsAction);
      empty = tr('restorePageHint');
      break;
    case 'tabs':
      title = tr('openTabs');
      empty = tr('noOpenTabs');
      actions.push(newTab, reopenTab);
      for (const item of tabs) {
        const { tabId, crashed } = item;
        const status = tabState(item) ?? (tabId === activeTabId ? tr('active') : '');
        const site = item.url !== 'about:blank' && item.title?.trim() && item.title !== item.url && new URL(item.url).host;
        rows.push({ key: tabId, title: tabLabel(item),
          detail: [status, site].filter(Boolean).join(' · '),
          actions: [button('select', crashed ? tr('restore') : tr('view'), { tabId }, { pressed: tabId === activeTabId }),
            button('close', tr('close'), { tabId }, { disabled: !tab && tabs.length === 1 })] });
      }
      break;
    case 'profiles':
      title = tr('profiles');
      if (ui.privateProfiles) actions.push(button('createProfile', tr('newPrivateProfile'), { ephemeral: true }));
      if (ui.namedProfiles) forms.push(form('profile', [field('label', tr('profileName'))], button('createProfile', tr('createProfile'))));
      for (const item of profiles) {
        const id = item.profileId;
        rows.push({ key: id, title: profileName(item), detail: item.removalPending ? tr('removalPending') : item.ephemeral ? tr('privateHint') : tr('storedOnDevice'),
          actions: [button('profile', tr('use'), { id }, { pressed: id === activeProfileId, disabled: !!item.removalPending }),
            ...(!item.builtInDefault ? [button('deleteProfile', tr('delete'), { id },
              { danger: true, confirmation: tr('deleteProfileConfirm', { name: profileName(item) }) })] : [])] });
      }
      break;
    case 'context': {
      title = tr('pageActions');
      actions.push(button('reload', tr('reload')), button('find', tr('findInPage')),
        button('close', tr('closeTab'), { tabId: tab.tabId }));
      const seen = new Set();
      const selected = [['Link', ui.contextMenu?.link], ['Image or media', ui.contextMenu?.media]];
      if (!selected.some(([, url]) => url)) selected.push(['Page', tab.url]);
      for (const [label, url] of selected) {
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const bookmark = bookmarks.find(item => item.url === url);
        const source = new URL(tab.url).origin, destination = new URL(url).origin;
        const download = label !== 'Page' && (ui.downloadTargets === 'http' ||
          ui.downloadTargets === 'same-origin' && source === destination) &&
          !ui.permissions.some(rule => (rule.origin === source || rule.origin === destination) && !rule.downloads);
        rows.push({ key: label, title: label === 'Link' ? tr('link') : label === 'Page' ? tr('page') : tr('media'), detail: url, actions: [
          ...(url === tab.url ? [] : [button('go', tr('openHere'), { address: url })]),
          button('background', tr('openBackground'), { url }),
          ...(ui.privateProfiles ? [button('private', tr('openPrivate'), { url })] : []),
          button('edit', bookmark ? tr('editBookmark') : tr('bookmark'), { id: bookmark?.id, url }),
          button('copy', tr('copyAddress'), {}, { copyAddress: url }),
          ...(download ? [button('panel', label === 'Link' ? tr('downloadLink') : tr('downloadMedia'),
            { name: 'downloads' }, { pageDownload: { url, tabId: tab.tabId } })] : []),
        ] });
      }
      break;
    }
    case 'edit': {
      const row = bookmarks.find(item => item.id === ui.editId);
      const url = row?.url || ui.bookmarkTarget?.url || tab?.url;
      const name = row?.title || ui.bookmarkTarget?.title || (url === tab?.url && tab?.title) || url;
      title = row ? tr('editBookmark') : tr('saveBookmark');
      const editor = form('bookmark-' + (row?.id ?? tab?.tabId), [
        field('title', tr('title'), name, true, true),
        { ...field('url', tr('webAddress'), url), invalid: tr('invalidAddress') },
        field('folder', tr('folder'), row?.folder, false),
      ], button('bookmark', tr('save')));
      if (row) editor.remove = removeBookmark(row);
      forms.push(editor);
      break;
    }
    case 'bookmarks': {
      title = tr('bookmarks');
      bookmarkImport = button('importBookmarks', title, { profileId: activeProfileId });
      const folders = [...new Set(bookmarks.map(row => row.folder).filter(Boolean))].sort();
      if (folders.length || ui.folder) for (const name of ['', ...folders]) {
        actions.push(button('folder', name || tr('allFolders'), { name }, { pressed: name === ui.folder }));
      }
      for (const row of bookmarks) {
        if ((ui.folder && ui.folder !== row.folder) || !match(row, ui.query)) continue;
        rows.push({ key: row.id, title: row.title, detail: [row.folder, row.url].filter(Boolean).join(' · '),
          actions: [open(row.url), button('edit', tr('edit'), { id: row.id }), removeBookmark(row)] });
      }
      empty = bookmarks.length ? tr('noMatchingBookmarks') : tr('emptyBookmarks');
      break;
    }
    case 'downloads':
      title = tr('downloads');
      empty = tr(ui.query ? 'noMatchingDownloads' : 'emptyDownloads');
      if (!ui.query) actions.push(button('clearDownloads', tr('clearList'), {}, {
        disabled: !downloads.some(item => item.status !== 'downloading'),
        danger: true, confirmation: tr('clearListConfirm'),
      }));
      for (const item of [...downloads].sort((a, b) => Number(b.status === 'downloading') - Number(a.status === 'downloading'))) {
        const { id, profileId, fileName, status } = item;
        const site = downloadSite(item.url);
        if (!match({ title: fileName, url: site && site.origin + '/' }, ui.query)) continue;
        const progress = { downloading: tr('downloading'), completed: tr('completed'), cancelled: tr('cancelled'), failed: tr('failed'), missing: tr('fileMissing') };
        const options = [];
        if (status === 'completed' && item.playableInClient) options.push(button('play', tr('play'), {},
          { download: { id, profileId, operation: 'play' } }));
        if (status === 'completed' && item.readableInClient) options.push(button('read', tr('read'), {},
          { download: { id, profileId, operation: 'read' } }));
        if (status !== 'downloading') options.push(button('forgetDownload', tr('removeFromList'), { id }));
        if (status === 'completed') options.push(button('forgetDownload', tr('deleteFile'), { id },
          { download: { id, profileId, operation: 'delete' } }));
        rows.push({ key: id, title: fileName, notes: progress[status] ?? status, detail: site?.host,
          actions: options });
      }
      break;
    case 'filters': {
      result.panel = subscriptionPanel(ui.filters, ui);
      return result;
    }
    case 'extensions': {
      title = profileTitle(tr('extensions'));
      const profileId = activeProfileId;
      actions.push(button('extension', tr('installExtension'), { profileId, kind: 'install' }));
      empty = tr('installExtensionHint');
      for (const item of ui.extensions) {
        const { id, enabled, name, version } = item;
        rows.push({ key: id, title: version ? name + ' · ' + version : name,
          detail: item.error || (enabled ? tr('enabled') : tr('disabled')),
          actions: [
            ...(enabled && item.hasAction && tab && !tab.crashed && !tab.sleeping && tab.url !== 'about:blank'
              ? [button('extension', tr('runOnTab'), { profileId, kind: 'perform', id, tabId: tab.tabId })] : []),
            button('extension', enabled ? tr('disable') : tr('enable'), { profileId, id, kind: enabled ? 'disable' : 'enable' }, { pressed: enabled }),
            button('extension', tr('remove'), { profileId, id, kind: 'remove' },
              { danger: true, confirmation: tr('removeExtensionConfirm', { name, profile: profileName(profile) }) }),
          ] });
      }
      break;
    }
    case 'scripts': {
      title = profileTitle(tr('pageScripts'));
      const profileId = activeProfileId;
      scriptImport = { url: ui.scriptSource ?? '', finish: button('importedScript', tr('installComplete'), { profileId }) };
      actions.push(button('open', 'Greasy Fork', { url: 'https://greasyfork.org/' }, { icon: 'external' }));
      actions.push(button('editScript', tr('addScript'), { profileId }));
      empty = tr('emptyScripts');
      for (const script of ui.scripts) {
        const { id, enabled, name, version } = script;
        rows.push({ key: id, title: version ? name + ' · ' + version : name,
          detail: [{ 'document-start': tr('documentStart'), 'document-end': tr('documentEnd'),
            'document-idle': tr('documentIdle') }[script.runAt] ?? script.runAt, ...script.matches].join(' · '), actions: [
            button('enableScript', enabled ? tr('disable') : tr('enable'), { profileId, id, enabled: !enabled }),
            ...(script.sourceUrl ? [button('checkScript', tr('checkUpdate'), { profileId, id })] : []),
            button('editScript', tr('edit'), { profileId, id }),
            button('removeScript', tr('remove'), { profileId, id }, { danger: true, confirmation: tr('removeScriptConfirm', { name, profile: profileName(profile) }) }),
          ] });
      }
      break;
    }
    case 'scriptEditor': {
      const item = ui.scripts.find(script => script.id === ui.editId);
      title = item ? tr('editName', { name: item.name }) : tr('addUserScript');
      actions.push(section('scripts', tr('cancel')));
      forms.push(form('script-' + (item?.id ?? 'new'), [{ ...field('code', tr('scriptPlaceholder'),
        item?.code, true, true), multiline: true }], button('installScript', tr('reviewInstall'), { id: item?.id, profileId: activeProfileId })));
      empty = tr('scriptPermissionHint');
      break;
    }
    case 'permissions': {
      title = profileTitle(tr('sitePermissions'));
      if (!ui.privateWindow) actions.push(section('profiles', tr('profiles')));
      const current = tab && new URL(tab.url).origin;
      const origins = new Set([...(current ? [current] : []), ...ui.permissions.map(rule => rule.origin)]);
      for (const origin of origins) {
        const rule = ui.permissions.find(item => item.origin === origin);
        const update = (name, allow) => ({ origin, name, allow, profileId: activeProfileId });
        const choices = [['popups', tr('popups')], ['downloads', tr('downloads')]].map(([name, label]) => {
          const allowed = rule?.[name] !== false;
          return button('permission', label + ' · ' + (allowed ? tr('allowed') : tr('blocked')), update(name, !allowed), { pressed: allowed });
        });
        if (rule) choices.push(button('permission', tr('reset'), update('reset')));
        rows.push({ key: origin, title: origin, detail: origin === current ? tr('currentSite') : tr('savedPermissions'), actions: choices });
      }
      empty = tr('emptyPermissions');
      break;
    }
    case 'privacy': {
      title = profileTitle(tr('clearBrowsingData'));
      if (!ui.privateWindow) actions.push(section('profiles', tr('profiles')));
      const recent = [[tr('lastHour'), { hours: 1 }], [tr('lastDay'), { hours: 24 }], [tr('lastWeek'), { hours: 168 }],
        [tr('lastFourWeeks'), { hours: 672 }]];
      const ranges = [[tr('allTime'), {}], ...recent];
      removal = { range: tr('timeRange'), limited: tr('allTimeOnly'), manage: tr('manageBySite'),
        status: ui.cleared ? tr('dataCleared') : undefined,
        submit: button('clearSelection', tr('clear'), { profileId: activeProfileId }, { danger: true }),
        ranges: [...recent, ranges[0]].map(([label, payload]) => ({ label, value: payload.hours ?? 0,
          confirm: profileTitle(tr('clearSelectionConfirm', { range: label })) })) };
      rows.push({ key: 'history', title: tr('browsingHistory'), detail: tr('keepTabsAndBookmarks'),
        actions: [...ranges, ...(site ? [[site, { site }]] : [])].map(([label, payload]) =>
          button('clearVisits', label, payload, { confirmation: tr('removeVisitsConfirm', { range: label, profile: profileName(profile) }) })) });
      rows.push({ key: 'downloads', title: tr('downloadHistory'), detail: tr('keepFilesAndTransfers'),
        actions: ranges.map(([label, payload]) => button('clearDownloads', label, payload, {
          disabled: !downloads.some(d => d.status !== 'downloading' && (!payload.hours || d.startedAt >= Date.now() - payload.hours * 3600000)),
          confirmation: tr('removeTransfersConfirm', { profile: profileName(profile) }) })) });
      const labels = { all: tr('websiteData'), cookies: tr('cookies'), storage: tr('siteStorage'), cache: tr('webCache') };
      const details = { all: tr('websiteDataHint'),
        cookies: tr('signOutHint'), storage: tr('storageHint'), cache: tr('cacheHint') };
      const clear = (kind, label, scope, target) => button('clearWebData', label,
        { kind, ...scope, profileId: activeProfileId }, {
          confirmation: tr('clearDataConfirm', { kind: labels[kind], target, profile: profileName(profile) })
            + ' ' + details[kind] + ' ' + tr('keepFiles'),
        });
      const policy = ui.removal;
      if (!policy) break;
      for (const kind of policy.kinds) {
        rows.push({ key: kind, title: labels[kind], detail: details[kind],
          actions: (policy.recent.includes(kind) ? ranges : ranges.slice(0, 1)).map(([label, payload]) => clear(kind, label, payload, label)) });
      }
      const targets = policy.siteScope === 'record' ? ui.sites : tab ? [new URL(tab.url).origin] : [];
      if (policy.bySite.length) for (const target of targets) {
        const detail = policy.siteScope === 'domain' ? tr('siteScope') :
          policy.siteScope === 'record' ? tr('webkitScope') : tr('originScope');
        rows.push({ key: 'site-' + target, title: target, detail, actions: policy.bySite.map(kind =>
          clear(kind, labels[kind], { site: target }, target + ' (' + detail + ')')) });
      }
      break;
    }
    case 'history':
      title = tr('history');
      for (const [label, payload] of [[tr('lastHour'), { hours: 1 }], [tr('lastDay'), { hours: 24 }], [tr('allVisits'), {}],
        ...(site ? [[site, { site }]] : [])]) {
        actions.push(button('clearVisits', tr('clear') + ' · ' + label, payload, { confirmation: tr('clearHistoryConfirm', { range: label }) }));
      }
      for (const row of history) if (match(row, ui.query)) {
        rows.push({ key: row.id, title: row.title, detail: localTimestamp(row.visitedAt, ui) + ' · ' + row.url,
          actions: [open(row.url), button('removeVisit', tr('remove'), { id: row.id })] });
      }
      empty = history.length ? tr('noMatchingVisits') : tr('emptyHistory');
      break;
  }
  result.panel = { title, forms, actions, rows, empty, scriptImport, bookmarkImport, removal };
  return result;
}
