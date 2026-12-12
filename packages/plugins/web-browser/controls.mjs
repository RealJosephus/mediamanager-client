const button = (id, label, payload, extra) => ({ id, label, payload, ...extra });
const field = (name, label, value = '', required = true, focus = false) => ({ name, label, value, required, focus });
const form = (key, fields, submit) => ({ key, fields, submit });
const section = (name, label) => button('panel', label, { name });
const open = url => button('open', 'Open', { url });
const match = (row, query) => !query || [row.title, row.url, row.folder].join(' ').toLowerCase().includes(query.toLowerCase());

function tree(tabs) {
  const children = new Map(), rows = [];
  for (const tab of tabs) {
    if (!children.has(tab.parentTabId)) children.set(tab.parentTabId, []);
    children.get(tab.parentTabId).push(tab);
  }
  const pending = (children.get(undefined) ?? []).map(tab => ({ tab, depth: 0 })).reverse();
  while (pending.length) {
    const { tab, depth } = pending.pop();
    rows.push({ tab, depth });
    for (const child of (children.get(tab.tabId) ?? []).slice().reverse()) pending.push({ tab: child, depth: depth + 1 });
  }
  return rows;
}

export function controls(state, ui) {
  const { activeTabId, tabs, profiles, bookmarks, history, downloads, activeProfileId } = state;
  const tab = tabs.find(item => item.tabId === activeTabId);
  const profile = profiles.find(item => item.profileId === activeProfileId);
  const panel = ui.panel || (!tab ? 'new' : undefined);
  const blank = panel === 'new';
  const site = tab && new URL(tab.url).hostname;
  const saved = bookmarks.find(row => row.url === tab?.url);
  const result = {
    leading: [
      button('back', 'Back', {}, { disabled: !tab?.canGoBack || !!panel }),
      button('forward', 'Forward', {}, { disabled: !tab?.canGoForward || !!panel }),
      button('reload', 'Reload', {}, { disabled: !tab || !!panel }),
      ...(tab && !panel && ui.filters?.count ? [button('toggleFilter', tab.adblockPaused ? 'Resume blocking' : 'Pause blocking',
        { tabId: tab.tabId, site }, { pressed: tab.adblockPaused })] : []),
      ...(tab && !panel && ui.scripts?.some(item => item.enabled) ? [button('toggleScripts', tab.scriptsPaused ? 'Resume scripts' : 'Pause scripts',
        { tabId: tab.tabId, site }, { pressed: tab.scriptsPaused })] : []),
    ],
    primary: form(blank ? 'new-' + activeProfileId : 'url-' + tab?.tabId,
      [field('address', 'Search or enter an address', blank ? '' : tab?.url, true, blank)], button('go', 'Go')),
    actions: [
      ...(tab?.video && !panel ? [button('videoShaders', tab.video.status === 'protected' ? 'Protected video' : 'Video shaders',
        { tabId: tab.tabId }, { disabled: tab.video.status !== 'available', pressed: !!tab.video.target })] : []),
      section('new', 'New tab'), section('tabs', 'Tabs (' + tabs.length + ')'),
      ...(tab ? [button('edit', saved ? 'Edit bookmark' : 'Save page', { id: saved?.id })] : []),
      section('bookmarks', 'Bookmarks'), section('history', 'History'),
      section('downloads', downloads.length ? 'Downloads (' + downloads.length + ')' : 'Downloads'),
      ...(tab && !panel ? [button('find', 'Find', {}, { pressed: ui.finding })] : []),
      ...(tab && !panel ? [section('context', 'Page')] : []),
      ...(ui.filters ? [section('filters', 'Filters')] : []),
      ...(ui.scripts ? [section('scripts', 'Scripts')] : []),
      section('profiles', (profile.ephemeral ? 'Private · ' : 'Profile · ') + profile.label),
    ],
  };
  if (ui.finding && !panel) {
    result.tools = form('find-' + tab.tabId, [field('text', 'Find in page', ui.findText, true, true)], button('match', 'Next'));
    result.actions.push(button('match', 'Previous', { backwards: true }, { disabled: !ui.findText }));
  }
  if (!panel) return result;
  const actions = tab && !tab.crashed ? [section(undefined, 'Return to page')] : [];
  const forms = [], rows = [];
  let title = '', empty;
  if (panel === 'history' || panel === 'profiles') actions.push(section('privacy', 'Clear browsing data'));
  if (['context', 'profiles', 'privacy'].includes(panel)) actions.push(section('permissions', 'Site permissions'));
  if (panel === 'history' || panel === 'bookmarks') {
    forms.push(form('filter-' + panel, [field('query', 'Filter by title or address', ui.query, false)], button('filter', 'Filter')));
  }
  switch (panel) {
    case 'new':
      title = profile.ephemeral ? 'Private tab' : 'New tab';
      for (const name of ui.engines) actions.push(button('searchEngine', name, { name }, { pressed: name === ui.search }));
      for (const row of bookmarks.slice(0, 10)) rows.push({ key: row.id, title: row.title, detail: row.url, actions: [open(row.url)] });
      empty = 'Search with ' + ui.search + ' or enter a web address above.';
      break;
    case 'tabs':
      title = 'Open tabs';
      empty = 'No open tabs in this profile.';
      for (const { tab: item, depth } of tree(tabs)) {
        const { tabId, crashed } = item;
        rows.push({ key: tabId, depth, title: item.title || item.url, detail: crashed ? 'Page stopped responding' : item.url,
          actions: [button('select', crashed ? 'Restore' : 'View', { tabId }, { pressed: tabId === activeTabId }),
            button('close', 'Close', { tabId })] });
      }
      break;
    case 'profiles':
      title = 'Profiles';
      if (ui.privateProfiles) actions.push(button('createProfile', 'New private profile', { ephemeral: true }));
      if (ui.namedProfiles) forms.push(form('profile', [field('label', 'Profile name')], button('createProfile', 'Create profile')));
      for (const item of profiles) {
        const id = item.profileId;
        rows.push({ key: id, title: item.label, detail: item.ephemeral ? 'Private · cleared on exit' : 'Stored on this device',
          actions: [button('profile', 'Use', { id }, { pressed: id === activeProfileId }),
            ...(!item.builtInDefault ? [button('deleteProfile', 'Delete', { id },
              { confirmation: 'Delete ' + item.label + ' and its saved pages, history and site data?' })] : [])] });
      }
      break;
    case 'context': {
      title = 'Page actions';
      actions.push(button('reload', 'Reload'), button('find', 'Find in page'),
        button('close', 'Close tab', { tabId: tab.tabId }));
      const seen = new Set();
      for (const [label, url] of [['Link', ui.contextMenu?.link], ['Image or media', ui.contextMenu?.media], ['Page', tab.url]]) {
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const bookmark = bookmarks.find(item => item.url === url);
        rows.push({ key: label, title: label, detail: url, actions: [
          ...(url === tab.url ? [] : [button('go', 'Open here', { address: url })]),
          button('open', 'Open in new tab', { url }),
          button('edit', bookmark ? 'Edit bookmark' : 'Bookmark', { id: bookmark?.id, url }),
          button('copy', 'Copy address', {}, { copyAddress: url }),
        ] });
      }
      break;
    }
    case 'edit': {
      const row = bookmarks.find(item => item.id === ui.editId);
      const url = row?.url || ui.bookmarkTarget || tab?.url;
      title = row ? 'Edit bookmark' : 'Save bookmark';
      forms.push(form('bookmark-' + (row?.id ?? tab?.tabId), [
        field('title', 'Title', row?.title || (url === tab?.url && tab?.title) || url, true, true),
        field('url', 'Web address', url), field('folder', 'Folder', row?.folder, false),
      ], button('bookmark', 'Save')));
      break;
    }
    case 'bookmarks': {
      title = 'Bookmarks';
      const folders = [...new Set(bookmarks.map(row => row.folder).filter(Boolean))].sort();
      if (folders.length || ui.folder) for (const name of ['', ...folders]) {
        actions.push(button('folder', name || 'All folders', { name }, { pressed: name === ui.folder }));
      }
      for (const row of bookmarks) {
        if ((ui.folder && ui.folder !== row.folder) || !match(row, ui.query)) continue;
        rows.push({ key: row.id, title: row.title, detail: [row.folder, row.url].filter(Boolean).join(' · '),
          actions: [open(row.url), button('edit', 'Edit', { id: row.id }), button('removeBookmark', 'Remove', { id: row.id })] });
      }
      empty = bookmarks.length ? 'No matching bookmarks.' : 'Save a page to add it here.';
      break;
    }
    case 'downloads':
      title = 'Downloads';
      empty = 'Files saved from this profile will appear here.';
      actions.push(button('clearDownloads', 'Clear list', {}, {
        disabled: !downloads.some(item => item.status !== 'downloading'),
        confirmation: 'Remove finished transfers from the list and keep the files on this device?',
      }));
      for (const item of downloads) {
        const { id, profileId, fileName, receivedBytes, status } = item;
        const options = [];
        if (status === 'completed' && item.playableInClient) options.push(button('play', 'Play', {},
          { download: { id, profileId, operation: 'play' } }));
        if (status !== 'downloading') options.push(button('forgetDownload', 'Remove from list', { id }));
        if (status === 'completed') options.push(button('forgetDownload', 'Delete file', { id },
          { download: { id, profileId, operation: 'delete' } }));
        rows.push({ key: id, title: fileName, detail: [status, receivedBytes.toLocaleString(ui.locale) + ' bytes', item.url].join(' · '),
          actions: options });
      }
      break;
    case 'filters': {
      const { count, sources, failure, busy } = ui.filters;
      title = busy ? 'Updating filters…' : 'Content filters · ' + count.toLocaleString(ui.locale) + ' rules';
      actions.push(button('subscription', 'Update now', {}, { disabled: busy || !sources.some(source => source.updated) }));
      if (failure) rows.push({ key: 'error', title: 'Could not update filters', detail: failure, actions: [] });
      for (const item of sources) {
        const { id, updated } = item;
        const action = updated ? button('subscription', 'Unsubscribe', { id, remove: true }, { disabled: busy }) :
          button('subscription', 'Subscribe', { id }, { disabled: busy, confirmation: 'Download ' + item.title + ' from ' +
            new URL(item.url).host + ' and check for updates daily while this browser is open? This applies to every profile.' });
        rows.push({ key: id, title: item.title, detail: updated ? 'Updated ' + new Date(updated).toLocaleString(ui.locale) : item.url,
          actions: [action] });
      }
      break;
    }
    case 'scripts': {
      title = 'Page scripts · ' + profile.label;
      const profileId = activeProfileId;
      actions.push(button('editScript', 'Add script', { profileId }));
      empty = 'Add a user script to this profile. Scripts only run on matching pages.';
      for (const script of ui.scripts) {
        const { id, enabled, name, version } = script;
        rows.push({ key: id, title: version ? name + ' · ' + version : name,
          detail: [script.runAt, ...script.matches].join(' · '), actions: [
            button('enableScript', enabled ? 'Disable' : 'Enable', { profileId, id, enabled: !enabled }, { pressed: enabled }),
            button('editScript', 'Edit', { profileId, id }),
            button('removeScript', 'Remove', { profileId, id }, { confirmation: 'Remove ' + name + ' and its saved values from ' + profile.label + '?' }),
          ] });
      }
      break;
    }
    case 'scriptEditor': {
      const item = ui.scripts.find(script => script.id === ui.editId);
      title = item ? 'Edit ' + item.name : 'Add a user script';
      actions.push(section('scripts', 'Cancel'));
      forms.push(form('script-' + (item?.id ?? 'new'), [{ ...field('code', 'Paste a script including its UserScript metadata block',
        item?.code, true, true), multiline: true }], button('installScript', 'Review and install', { id: item?.id, profileId: activeProfileId })));
      empty = 'Use @match for pages and @connect for network destinations. Installing reloads the current page.';
      break;
    }
    case 'permissions': {
      title = 'Site permissions · ' + profile.label;
      actions.push(section('profiles', 'Profiles'));
      const current = tab && new URL(tab.url).origin;
      const origins = new Set([...(current ? [current] : []), ...ui.permissions.map(rule => rule.origin)]);
      for (const origin of origins) {
        const rule = ui.permissions.find(item => item.origin === origin);
        const update = (name, allow) => ({ origin, name, allow, profileId: activeProfileId });
        const choices = [['popups', 'Pop-ups'], ['downloads', 'Downloads']].map(([name, label]) => {
          const allowed = rule?.[name] !== false;
          return button('permission', label + (allowed ? ' · Allowed' : ' · Blocked'), update(name, !allowed), { pressed: allowed });
        });
        if (rule) choices.push(button('permission', 'Reset', update('reset')));
        rows.push({ key: origin, title: origin, detail: origin === current ? 'Current site' : 'Saved site permissions', actions: choices });
      }
      empty = 'Open a page to change its pop-up and download permissions.';
      break;
    }
    case 'privacy': {
      title = (ui.cleared ? 'Site data cleared · ' : 'Clear browsing data · ') + profile.label;
      actions.push(section('profiles', 'Profiles'));
      const recent = [['Last hour', { hours: 1 }], ['Last day', { hours: 24 }], ['Last week', { hours: 168 }]];
      const ranges = [['All time', {}], ...recent];
      rows.push({ key: 'history', title: 'Browsing history', detail: 'Keep open tabs and bookmarks.',
        actions: [...ranges, ...(site ? [[site, { site }]] : [])].map(([label, payload]) =>
          button('clearVisits', label, payload, { confirmation: 'Remove visits for ' + label + ' in ' + profile.label + '?' })) });
      rows.push({ key: 'downloads', title: 'Download history', detail: 'Keep files and active transfers.',
        actions: [button('clearDownloads', 'Clear list', {}, { disabled: !downloads.some(d => d.status !== 'downloading'),
          confirmation: 'Remove finished transfers for ' + profile.label + ' and keep all files?' })] });
      const labels = { all: 'All website data', cookies: 'Cookies', storage: 'Site storage', cache: 'Web cache' };
      const details = { all: 'Includes cookies, site storage and cached resources. You may be signed out.',
        cookies: 'You may be signed out.', storage: 'Includes databases and offline site data.', cache: 'Pages may take longer to load.' };
      const clear = (kind, label, scope, target) => button('clearWebData', label,
        { kind, ...scope, profileId: activeProfileId }, {
          confirmation: 'Clear ' + labels[kind].toLowerCase() + ' for ' + target + ' in ' + profile.label
            + '? ' + details[kind] + ' Downloaded files are kept.',
        });
      const policy = ui.removal;
      if (!policy) break;
      for (const kind of policy.kinds) {
        rows.push({ key: kind, title: labels[kind], detail: details[kind],
          actions: (policy.recent.includes(kind) ? ranges : ranges.slice(0, 1)).map(([label, payload]) => clear(kind, label, payload, label)) });
      }
      const targets = policy.siteScope === 'record' ? ui.sites : tab ? [new URL(tab.url).origin] : [];
      if (policy.bySite.length) for (const target of targets) {
        const detail = policy.siteScope === 'domain' ? 'Includes the parent site and all its subdomains.' :
          policy.siteScope === 'record' ? 'Includes all data grouped under this site by WebKit.' : 'For this origin only.';
        rows.push({ key: 'site-' + target, title: target, detail, actions: policy.bySite.map(kind =>
          clear(kind, labels[kind], { site: target }, target + ' (' + detail + ')')) });
      }
      break;
    }
    case 'history':
      title = 'History';
      for (const [label, payload] of [['Last hour', { hours: 1 }], ['Last day', { hours: 24 }], ['All visits', {}],
        ...(site ? [[site, { site }]] : [])]) {
        actions.push(button('clearVisits', 'Clear · ' + label, payload, { confirmation: 'Clear browsing history for ' + label + '?' }));
      }
      for (const row of history) if (match(row, ui.query)) {
        rows.push({ key: row.id, title: row.title, detail: new Date(row.visitedAt).toLocaleString(ui.locale) + ' · ' + row.url,
          actions: [open(row.url), button('removeVisit', 'Remove', { id: row.id })] });
      }
      empty = history.length ? 'No matching visits.' : 'No browsing history in this profile.';
      break;
  }
  result.panel = { title, forms, actions, rows, empty };
  return result;
}
