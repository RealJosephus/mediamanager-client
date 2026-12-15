import { localize, localTimestamp } from '../localize.mjs';
import messages from './labels.mjs';
import { subscriptionPanel } from '../web-subscriptions.mjs';

const button = (id, label, payload, extra) => ({ id, label, payload, ...extra });
const field = (name, label, value = '', required = true, focus = false) => ({ name, label, value, required, focus });
const form = (key, fields, submit) => ({ key, fields, submit });
const section = (name, label) => button('panel', label, { name });
const match = (row, query) => !query || [row.title, row.url, row.folder].join(' ').toLowerCase().includes(query.toLowerCase());

export function controls(state, ui) {
  const tr = localize(messages, ui.locale);
  const open = url => button('open', tr('Open'), { url });
  const profileName = item => item.builtInDefault ? tr('Default') : item.ephemeral ? tr('Private') : item.label;
  const { activeTabId, tabs, profiles, bookmarks, history, downloads, activeProfileId } = state;
  const selected = tabs.find(item => item.tabId === activeTabId);
  const tab = selected?.url === 'about:blank' ? undefined : selected;
  const tabLabel = item => item.url === 'about:blank' ? tr('New tab') : item.title || item.url;
  const profile = profiles.find(item => item.profileId === activeProfileId);
  const panel = ui.panel || (!tab ? 'new' : undefined);
  const blank = panel === 'new';
  const site = tab && new URL(tab.url).hostname;
  const saved = bookmarks.find(row => row.url === tab?.url);
  const meta = new URL(tab?.url ?? 'about:blank');
  const back = button('back', tr('Back'), {}, { icon: 'back', disabled: !tab?.canGoBack });
  const forward = button('forward', tr('Forward'), {}, { icon: 'forward', disabled: !tab?.canGoForward });
  const reload = tab?.loading ? button('stop', tr('Stop loading'), {}, { icon: 'stop' }) :
    button('reload', tr('Reload'), {}, { icon: 'reload', disabled: !tab });
  const close = selected && button('close', tr('Close tab'), { tabId: selected.tabId }, { icon: 'close' });
  const backAction = panel ? (panel === 'scriptEditor' ? section('scripts', tr('Cancel')) :
    panel === 'edit' && ui.fromBookmarks ? section('bookmarks', tr('Back to bookmarks')) :
    tab && !tab.crashed ? section(undefined, tr('Return to page')) : panel !== 'new' && panel !== 'recovery' ?
      section(tab?.crashed ? 'recovery' : undefined, tr('Back')) : blank && selected && tabs.length > 1 ? close : undefined) :
    ui.finding ? button('find', tr('Close find bar')) : tab?.canGoBack ? back : tab?.parentTabId ? close : undefined;
  const tabsAction = { ...section('tabs', tr('Tabs ({count})', { count: tabs.length.toLocaleString(ui.formatLocale ?? ui.locale) })), icon: 'tabs', badge: tabs.length };
  const bookmark = tab && button('edit', saved ? tr('Edit bookmark') : tr('Save page'), { id: saved?.id },
    { icon: saved ? 'bookmark-filled' : 'bookmark', pressed: !!saved });
  const scriptCount = tab?.activeScriptCount ?? 0;
  const profileAction = { ...section('profiles', (profile.ephemeral ? tr('Private') : tr('Profile')) + ' · ' + profileName(profile)),
    icon: profile.ephemeral ? 'incognito' : 'user' };
  const scriptToggle = tab && ui.scripts?.some(item => item.enabled) && button('toggleScripts', tab.scriptsPaused ? tr('Resume scripts') : tr('Pause scripts'),
    { tabId: tab.tabId, site }, { icon: 'script', input: 'switch', pressed: !tab.scriptsPaused, badge: scriptCount });
  const filterToggle = tab && !!ui.filters?.count && button('toggleFilter', tr('Block ads on this site'),
    { tabId: tab.tabId, site }, { icon: tab.adblockPaused ? 'shield-off' : 'shield', input: 'switch', pressed: !tab.adblockPaused });
  const find = tab && !tab.crashed ? button('find', tr('Find in page'), {}, { icon: 'find', pressed: ui.finding }) : undefined;
  const shader = tab?.video ? button('videoShaders',
    tab.video.status === 'protected' ? tr('Protected video') : tab.video.spatial ? tr('Video shaders and headset') : tr('Video shaders'), { tabId: tab.tabId }, {
      icon: 'shader', pressed: !!tab.video.target, disabled: tab.video.status !== 'available' && !tab.video.spatial,
      disabledReason: tab.video.status === 'protected' ? tr('This video is protected. Showing the original picture.') :
        tab.video.status !== 'available' && !tab.video.spatial ? tr('Video enhancement is unavailable.') : undefined,
    }) : undefined;
  const siteActions = [filterToggle, scriptToggle].filter(Boolean);
  const mobile = tab?.contentMode === 'mobile';
  const layouts = !tab || tab.crashed ? [] : [
    button('contentMode', mobile ? tr('Request desktop site') : tr('Request mobile site'),
      { tabId: tab.tabId, site, mode: mobile ? 'desktop' : 'mobile' }, { icon: mobile ? 'desktop' : 'mobile' }),
    ui.layoutOverride && button('contentMode', tr('Use device default'), { tabId: tab.tabId, site, mode: 'auto' }, { icon: 'reload' }),
  ].filter(Boolean);
  const newTab = { ...section('new', tr('New tab')), icon: 'plus' };
  const reopenTab = button('reopen', tr('Reopen closed tab'), {}, { icon: 'history', disabled: !ui.canReopen });
  const chrome = {
    mode: 'browser', title: tr('Browser'), contentMode: tab?.contentMode || 'auto',
    omnibox: {
      displayHost: blank ? '' : meta.host, fullUrl: blank ? '' : tab?.url ?? '', loading: !!tab?.loading,
      security: blank ? 'blank' : meta.protocol === 'https:' ? 'https' : 'http', bookmarked: !!saved,
      shieldState: !filterToggle ? 'unavailable' : tab.adblockPaused ? 'paused' : 'active',
      activeScriptCount: scriptCount, searchEngine: ui.search,
      engines: ui.engines.map(name => button('searchEngine', name, { name }, { pressed: name === ui.search, input: 'radio' })),
    },
    primaryActions: [back, forward, reload, tabsAction],
    overflowSections: [
      { label: tr('Page'), actions: [bookmark, find, shader, ...layouts, tab && { ...section('context', tr('Page actions')), icon: 'external' }].filter(Boolean) },
      { label: tr('Browse'), actions: [newTab, reopenTab, { ...section('bookmarks', tr('Bookmarks')), icon: 'bookmark' },
        { ...section('history', tr('History')), icon: 'history' },
        { ...section('downloads', downloads.length ? tr('Downloads') + ' (' + downloads.length.toLocaleString(ui.formatLocale ?? ui.locale) + ')' : tr('Downloads')),
          icon: 'download', badge: downloads.filter(item => item.status === 'downloading').length || undefined }] },
      { label: tr('Manage'), actions: [
        ui.filters && { ...section('filters', tr('Ad blocking')), icon: 'shield' },
        ui.scripts && { ...section('scripts', tr('Scripts')), icon: 'script' },
        ui.extensions && { ...section('extensions', tr('Extensions')), icon: 'external' },
        { ...section('permissions', tr('Site permissions')), icon: 'lock' },
        { ...section('privacy', tr('Clear browsing data')), icon: 'trash' }, profileAction,
        ui.privateProfiles && button('createProfile', tr('New private profile'), { ephemeral: true }, { icon: 'incognito' }),
      ].filter(Boolean) },
    ],
    tabs: tabs.map(item => ({ tabId: item.tabId, label: tabLabel(item), depth: 0,
      status: item.crashed ? 'crashed' : item.sleeping ? 'sleeping' : item.loading ? 'loading' : item.tabId === activeTabId ? 'active' : 'ready',
      select: button('select', item.crashed ? tr('Restore') : tr('View'), { tabId: item.tabId }, { pressed: item.tabId === activeTabId }),
      close: button('close', tr('Close tab'), { tabId: item.tabId }, { icon: 'close', disabled: !tab && tabs.length === 1 }) })),
    find, bookmark, siteActions, profile: profileAction, newTab, reopenTab, back: backAction,
    mediaAccessory: shader && { status: tab.video.status, shaderActive: !!tab.video.target, spatialCaptureAvailable: !!tab.video.spatial, action: shader },
    activeSheet: ({ context: 'context-menu', filters: 'shields', edit: 'bookmark-editor', scriptEditor: 'script-editor' })[panel] ?? panel,
    findBar: tab && { open: ui.finding, query: ui.findText, result: tab.matches?.query === ui.findText ? tab.matches : undefined,
      previous: button('match', tr('Previous match'), { backwards: true }, { disabled: !ui.findText, icon: 'back' }),
      close: button('find', tr('Close find bar'), {}, { icon: 'close' }) },
  };
  const result = {
    chrome,
    leading: [
      button('back', tr('Back'), {}, { disabled: !tab?.canGoBack || !!panel }),
      button('forward', tr('Forward'), {}, { disabled: !tab?.canGoForward || !!panel }),
      button('reload', tr('Reload'), {}, { disabled: !tab || !!panel }),
      ...(tab && !panel && ui.filters?.count ? [button('toggleFilter', tab.adblockPaused ? tr('Resume blocking') : tr('Pause blocking'),
        { tabId: tab.tabId, site }, { pressed: tab.adblockPaused })] : []),
      ...(tab && !panel && ui.scripts?.some(item => item.enabled) ? [button('toggleScripts', tab.scriptsPaused ? tr('Resume scripts') : tr('Pause scripts'),
        { tabId: tab.tabId, site }, { pressed: tab.scriptsPaused })] : []),
    ],
    primary: form(blank ? 'new-' + (activeTabId ?? activeProfileId) : 'url-' + tab?.tabId,
      [field('address', tr('Search or enter an address'), blank ? '' : tab?.url, true, blank)], button('go', tr('Go'))),
    actions: [
      ...(tab?.video && !panel ? [button('videoShaders', tab.video.status === 'protected' ? tr('Protected video') : tab.video.spatial ? tr('Video shaders and headset') : tr('Video shaders'),
        { tabId: tab.tabId }, { disabled: tab.video.status !== 'available' && !tab.video.spatial, pressed: !!tab.video.target })] : []),
      section('new', tr('New tab')), section('tabs', tr('Tabs ({count})', { count: tabs.length.toLocaleString(ui.formatLocale ?? ui.locale) })),
      ...(tab ? [button('edit', saved ? tr('Edit bookmark') : tr('Save page'), { id: saved?.id })] : []),
      section('bookmarks', tr('Bookmarks')), section('history', tr('History')),
      section('downloads', downloads.length ? tr('Downloads') + ' (' + downloads.length.toLocaleString(ui.formatLocale ?? ui.locale) + ')' : tr('Downloads')),
      ...(tab && !panel ? [button('find', tr('Find'), {}, { pressed: ui.finding })] : []),
      ...(tab && !panel ? [section('context', tr('Page'))] : []),
      ...(ui.filters ? [section('filters', tr('Ad blocking'))] : []),
      ...(ui.scripts ? [section('scripts', tr('Scripts'))] : []),
      ...(ui.extensions ? [section('extensions', tr('Extensions'))] : []),
      section('profiles', (profile.ephemeral ? tr('Private') : tr('Profile')) + ' · ' + profileName(profile)),
    ],
  };
  if (ui.finding && !panel) {
    result.tools = form('find-' + tab.tabId, [field('text', tr('Find in page'), ui.findText, true, true)], button('match', tr('Next')));
    result.actions.push(button('match', tr('Previous'), { backwards: true }, { disabled: !ui.findText }));
  }
  if (!panel) return result;
  const editing = panel === 'edit' || panel === 'scriptEditor';
  const actions = tab && !tab.crashed && !editing ? [section(undefined, tr('Return to page'))] : [];
  const forms = [], rows = [];
  let title = '', empty;
  if (panel === 'history' || panel === 'profiles') actions.push(section('privacy', tr('Clear browsing data')));
  if (['context', 'profiles', 'privacy'].includes(panel)) actions.push(section('permissions', tr('Site permissions')));
  if (panel === 'history' || panel === 'bookmarks') {
    forms.push(form('filter-' + panel, [field('query', tr('Filter by title or address'), ui.query, false)], button('filter', tr('Filter'))));
  }
  switch (panel) {
    case 'new':
      title = profile.ephemeral ? tr('Private tab') : tr('New tab');
      actions.push({ ...section('bookmarks', tr('Bookmarks')), icon: 'bookmark' },
        { ...section('history', tr('History')), icon: 'history' },
        { ...section('downloads', tr('Downloads')), icon: 'download' });
      for (const row of bookmarks.slice(0, 10)) rows.push({ key: row.id, title: row.title, detail: row.url, actions: [open(row.url)] });
      empty = tr('Search with {engine} or enter a web address above.', { engine: ui.search });
      break;
    case 'recovery':
      title = tr('Page stopped responding');
      actions.push(button('reload', tr('Restore this page')), close, tabsAction);
      empty = tr('Only this tab stopped. Restoring opens the last address and may lose form values or the scroll position.');
      break;
    case 'tabs':
      title = tr('Open tabs');
      empty = tr('No open tabs in this profile.');
      actions.push(newTab, reopenTab);
      for (const item of tabs) {
        const { tabId, crashed } = item;
        const status = crashed ? tr('Page stopped responding') : item.sleeping ? tr('Sleeping') : item.loading ? tr('Loading') :
          tabId === activeTabId ? tr('Active') : '';
        rows.push({ key: tabId, title: tabLabel(item),
          detail: [status, item.url === 'about:blank' ? undefined : item.url].filter(Boolean).join(' · '),
          actions: [button('select', crashed ? tr('Restore') : tr('View'), { tabId }, { pressed: tabId === activeTabId }),
            button('close', tr('Close'), { tabId }, { disabled: !tab && tabs.length === 1 })] });
      }
      break;
    case 'profiles':
      title = tr('Profiles');
      if (ui.privateProfiles) actions.push(button('createProfile', tr('New private profile'), { ephemeral: true }));
      if (ui.namedProfiles) forms.push(form('profile', [field('label', tr('Profile name'))], button('createProfile', tr('Create profile'))));
      for (const item of profiles) {
        const id = item.profileId;
        rows.push({ key: id, title: profileName(item), detail: item.ephemeral ? tr('Private · cleared on exit') : tr('Stored on this device'),
          actions: [button('profile', tr('Use'), { id }, { pressed: id === activeProfileId }),
            ...(!item.builtInDefault ? [button('deleteProfile', tr('Delete'), { id },
              { confirmation: tr('Delete {name} and its saved pages, history and site data?', { name: profileName(item) }) })] : [])] });
      }
      break;
    case 'context': {
      title = tr('Page actions');
      actions.push(button('reload', tr('Reload')), button('find', tr('Find in page')),
        button('close', tr('Close tab'), { tabId: tab.tabId }));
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
        rows.push({ key: label, title: tr(label), detail: url, actions: [
          ...(url === tab.url ? [] : [button('go', tr('Open here'), { address: url })]),
          button('background', tr('Open in background tab'), { url }),
          ...(ui.privateProfiles ? [button('private', tr('Open in private profile'), { url })] : []),
          button('edit', bookmark ? tr('Edit bookmark') : tr('Bookmark'), { id: bookmark?.id, url }),
          button('copy', tr('Copy address'), {}, { copyAddress: url }),
          ...(download ? [button('panel', label === 'Link' ? tr('Download link') : tr('Download media'),
            { name: 'downloads' }, { pageDownload: { url, tabId: tab.tabId } })] : []),
        ] });
      }
      break;
    }
    case 'edit': {
      const row = bookmarks.find(item => item.id === ui.editId);
      const url = row?.url || ui.bookmarkTarget || tab?.url;
      title = row ? tr('Edit bookmark') : tr('Save bookmark');
      forms.push(form('bookmark-' + (row?.id ?? tab?.tabId), [
        field('title', tr('Title'), row?.title || (url === tab?.url && tab?.title) || url, true, true),
        field('url', tr('Web address'), url), field('folder', tr('Folder'), row?.folder, false),
      ], button('bookmark', tr('Save'))));
      break;
    }
    case 'bookmarks': {
      title = tr('Bookmarks');
      const folders = [...new Set(bookmarks.map(row => row.folder).filter(Boolean))].sort();
      if (folders.length || ui.folder) for (const name of ['', ...folders]) {
        actions.push(button('folder', name || tr('All folders'), { name }, { pressed: name === ui.folder }));
      }
      for (const row of bookmarks) {
        if ((ui.folder && ui.folder !== row.folder) || !match(row, ui.query)) continue;
        rows.push({ key: row.id, title: row.title, detail: [row.folder, row.url].filter(Boolean).join(' · '),
          actions: [open(row.url), button('edit', tr('Edit'), { id: row.id }), button('removeBookmark', tr('Remove'), { id: row.id })] });
      }
      empty = bookmarks.length ? tr('No matching bookmarks.') : tr('Save a page to add it here.');
      break;
    }
    case 'downloads':
      title = tr('Downloads');
      empty = tr('Files saved from this profile will appear here.');
      actions.push(button('clearDownloads', tr('Clear list'), {}, {
        disabled: !downloads.some(item => item.status !== 'downloading'),
        confirmation: tr('Remove finished transfers from the list and keep the files on this device?'),
      }));
      for (const item of downloads) {
        const { id, profileId, fileName, receivedBytes, totalBytes, status } = item;
        const size = tr(totalBytes > 0 ? '{size} of {total} bytes' : '{size} bytes',
          { size: receivedBytes.toLocaleString(ui.formatLocale ?? ui.locale), total: totalBytes?.toLocaleString(ui.formatLocale ?? ui.locale) });
        const progress = { downloading: tr('Downloading'), completed: tr('Completed'), cancelled: tr('Cancelled'), failed: tr('Failed'), missing: tr('File missing') };
        const options = [];
        if (status === 'completed' && item.playableInClient) options.push(button('play', tr('Play'), {},
          { download: { id, profileId, operation: 'play' } }));
        if (status === 'completed' && item.readableInClient) options.push(button('read', tr('Read'), {},
          { download: { id, profileId, operation: 'read' } }));
        if (status !== 'downloading') options.push(button('forgetDownload', tr('Remove from list'), { id }));
        if (status === 'completed') options.push(button('forgetDownload', tr('Delete file'), { id },
          { download: { id, profileId, operation: 'delete' } }));
        rows.push({ key: id, title: fileName, detail: [progress[status] ?? status, size, item.url].join(' · '),
          actions: options });
      }
      break;
    case 'filters': {
      const panel = subscriptionPanel(ui.filters, ui);
      title = panel.title;
      actions.push(...panel.actions);
      rows.push(...panel.rows);
      break;
    }
    case 'extensions': {
      title = tr('Extensions') + ' · ' + profileName(profile);
      const profileId = activeProfileId;
      actions.push(button('extension', tr('Install unpacked extension'), { profileId, kind: 'install' }));
      empty = tr('Choose a local folder containing a Manifest V3 extension. Review its access before installing it.');
      for (const item of ui.extensions) {
        const { id, enabled, name, version } = item;
        rows.push({ key: id, title: version ? name + ' · ' + version : name,
          detail: item.error || (enabled ? tr('Enabled') : tr('Disabled')),
          actions: [
            ...(enabled && item.hasAction && tab && !tab.crashed && !tab.sleeping && tab.url !== 'about:blank'
              ? [button('extension', tr('Run on this tab'), { profileId, kind: 'perform', id, tabId: tab.tabId })] : []),
            button('extension', enabled ? tr('Disable') : tr('Enable'), { profileId, id, kind: enabled ? 'disable' : 'enable' }, { pressed: enabled }),
            button('extension', tr('Remove'), { profileId, id, kind: 'remove' },
              { confirmation: tr('Remove {name} and its saved data from {profile}?', { name, profile: profileName(profile) }) }),
          ] });
      }
      break;
    }
    case 'scripts': {
      title = tr('Page scripts') + ' · ' + profileName(profile);
      const profileId = activeProfileId;
      actions.push(button('editScript', tr('Add script'), { profileId }));
      empty = tr('Add a user script to this profile. Scripts only run on matching pages.');
      for (const script of ui.scripts) {
        const { id, enabled, name, version } = script;
        rows.push({ key: id, title: version ? name + ' · ' + version : name,
          detail: [{ 'document-start': tr('Document start'), 'document-end': tr('Document end'),
            'document-idle': tr('Document idle') }[script.runAt] ?? script.runAt, ...script.matches].join(' · '), actions: [
            button('enableScript', enabled ? tr('Disable') : tr('Enable'), { profileId, id, enabled: !enabled }, { pressed: enabled }),
            button('editScript', tr('Edit'), { profileId, id }),
            button('removeScript', tr('Remove'), { profileId, id }, { confirmation: tr('Remove {name} and its saved values from {profile}?', { name, profile: profileName(profile) }) }),
          ] });
      }
      break;
    }
    case 'scriptEditor': {
      const item = ui.scripts.find(script => script.id === ui.editId);
      title = item ? tr('Edit {name}', { name: item.name }) : tr('Add a user script');
      actions.push(section('scripts', tr('Cancel')));
      forms.push(form('script-' + (item?.id ?? 'new'), [{ ...field('code', tr('Paste a script including its UserScript metadata block'),
        item?.code, true, true), multiline: true }], button('installScript', tr('Review and install'), { id: item?.id, profileId: activeProfileId })));
      empty = tr('Use @match for pages and @connect for network destinations. Installing reloads the current page.');
      break;
    }
    case 'permissions': {
      title = tr('Site permissions') + ' · ' + profileName(profile);
      actions.push(section('profiles', tr('Profiles')));
      const current = tab && new URL(tab.url).origin;
      const origins = new Set([...(current ? [current] : []), ...ui.permissions.map(rule => rule.origin)]);
      for (const origin of origins) {
        const rule = ui.permissions.find(item => item.origin === origin);
        const update = (name, allow) => ({ origin, name, allow, profileId: activeProfileId });
        const choices = [['popups', tr('Pop-ups')], ['downloads', tr('Downloads')]].map(([name, label]) => {
          const allowed = rule?.[name] !== false;
          return button('permission', label + ' · ' + (allowed ? tr('Allowed') : tr('Blocked')), update(name, !allowed), { pressed: allowed });
        });
        if (rule) choices.push(button('permission', tr('Reset'), update('reset')));
        rows.push({ key: origin, title: origin, detail: origin === current ? tr('Current site') : tr('Saved site permissions'), actions: choices });
      }
      empty = tr('Open a page to change its pop-up and download permissions.');
      break;
    }
    case 'privacy': {
      title = (ui.cleared ? tr('Site data cleared') + ' · ' : tr('Clear browsing data') + ' · ') + profileName(profile);
      actions.push(section('profiles', tr('Profiles')));
      const recent = [[tr('Last hour'), { hours: 1 }], [tr('Last day'), { hours: 24 }], [tr('Last week'), { hours: 168 }]];
      const ranges = [[tr('All time'), {}], ...recent];
      rows.push({ key: 'history', title: tr('Browsing history'), detail: tr('Keep open tabs and bookmarks.'),
        actions: [...ranges, ...(site ? [[site, { site }]] : [])].map(([label, payload]) =>
          button('clearVisits', label, payload, { confirmation: tr('Remove visits for {range} in {profile}?', { range: label, profile: profileName(profile) }) })) });
      rows.push({ key: 'downloads', title: tr('Download history'), detail: tr('Keep files and active transfers.'),
        actions: [button('clearDownloads', tr('Clear list'), {}, { disabled: !downloads.some(d => d.status !== 'downloading'),
          confirmation: tr('Remove finished transfers for {profile} and keep all files?', { profile: profileName(profile) }) })] });
      const labels = { all: tr('All website data'), cookies: tr('Cookies'), storage: tr('Site storage'), cache: tr('Web cache') };
      const details = { all: tr('Includes cookies, site storage and cached resources. You may be signed out.'),
        cookies: tr('You may be signed out.'), storage: tr('Includes databases and offline site data.'), cache: tr('Pages may take longer to load.') };
      const clear = (kind, label, scope, target) => button('clearWebData', label,
        { kind, ...scope, profileId: activeProfileId }, {
          confirmation: tr('Clear {kind} for {target} in {profile}?', { kind: labels[kind], target, profile: profileName(profile) })
            + ' ' + details[kind] + ' ' + tr('Downloaded files are kept.'),
        });
      const policy = ui.removal;
      if (!policy) break;
      for (const kind of policy.kinds) {
        rows.push({ key: kind, title: labels[kind], detail: details[kind],
          actions: (policy.recent.includes(kind) ? ranges : ranges.slice(0, 1)).map(([label, payload]) => clear(kind, label, payload, label)) });
      }
      const targets = policy.siteScope === 'record' ? ui.sites : tab ? [new URL(tab.url).origin] : [];
      if (policy.bySite.length) for (const target of targets) {
        const detail = policy.siteScope === 'domain' ? tr('Includes the parent site and all its subdomains.') :
          policy.siteScope === 'record' ? tr('Includes all records grouped by WebKit, including the parent site and subdomains.') : tr('Only this exact scheme, host and port.');
        rows.push({ key: 'site-' + target, title: target, detail, actions: policy.bySite.map(kind =>
          clear(kind, labels[kind], { site: target }, target + ' (' + detail + ')')) });
      }
      break;
    }
    case 'history':
      title = tr('History');
      for (const [label, payload] of [[tr('Last hour'), { hours: 1 }], [tr('Last day'), { hours: 24 }], [tr('All visits'), {}],
        ...(site ? [[site, { site }]] : [])]) {
        actions.push(button('clearVisits', tr('Clear') + ' · ' + label, payload, { confirmation: tr('Clear browsing history for {range}?', { range: label }) }));
      }
      for (const row of history) if (match(row, ui.query)) {
        rows.push({ key: row.id, title: row.title, detail: localTimestamp(row.visitedAt, ui) + ' · ' + row.url,
          actions: [open(row.url), button('removeVisit', tr('Remove'), { id: row.id })] });
      }
      empty = history.length ? tr('No matching visits.') : tr('No browsing history in this profile.');
      break;
  }
  result.panel = { title, forms, actions, rows, empty };
  return result;
}
