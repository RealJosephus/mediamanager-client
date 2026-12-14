import { subscriptions, subscriptionPanel } from './web-subscriptions.mjs';

const action = (id, label, icon, payload, extra) => ({ id, label, icon, payload, ...extra });
const field = (name, label) => ({ name, label, required: true });
const identity = () => crypto.randomUUID().replace(/-/g, '');

export async function siteWorkspace(site, context) {
  const { storage, webEngine: engine } = context;
  if (!engine) throw Error('This site requires a web engine');
  const filters = await subscriptions(context);
  let profiles = await engine.listProfiles();
  const saved = await storage.get('profile');
  let profile = profiles.find(row => row.profileId === saved && engine.namedProfiles) ?? profiles[0];
  let tab, panel, override, original = false, disposed = false;
  const mode = () => override ?? (engine.defaultContentMode === 'mobile' ? site.phone : 'desktop');
  const links = () => site.links(mode());
  const home = () => links().home;
  const layouts = ['desktop', 'mobile', ...(site.phone === 'hybrid-watch' ? ['hybrid-watch'] : [])];

  async function preferences() {
    const value = await engine.getProfileValue(profile.profileId, 'site-mode');
    override = layouts.includes(value) ? value : undefined;
    original = await engine.getProfileValue(profile.profileId, 'original-page') === 'true';
  }

  async function visit(input, replace = false) {
    if (disposed) throw Error('Site closed');
    const url = site.layout(input, mode());
    if (!tab || tab.crashed || replace) {
      const next = await engine.openTab({ profileId: profile.profileId, url, contentMode: mode(), originalPage: original });
      try {
        if (tab) await engine.closeTab(tab.tabId);
        if (disposed) throw Error('Site closed');
      } catch (reason) { await engine.closeTab(next.tabId); throw reason; }
      tab = next;
    } else tab = await engine.navigateTab(tab.tabId, url);
    panel = undefined;
  }

  async function changeLayout(layout, restore) {
    const previous = { override, original };
    const key = restore !== undefined ? 'original-page' : 'site-mode';
    const value = () => restore !== undefined ? String(original) : override ?? 'auto';
    if (restore !== undefined) original = restore;
    else if (layouts.includes(layout) || layout === 'auto') override = layout === 'auto' ? undefined : layout;
    else throw Error('Unsupported site layout');
    try {
      await engine.setProfileValue(profile.profileId, key, value());
      await visit(tab?.url ?? home(), true);
    } catch (error) {
      ({ override, original } = previous);
      await engine.setProfileValue(profile.profileId, key, value());
      throw error;
    }
  }

  async function selectProfile(id) {
    const next = profiles.find(row => row.profileId === id);
    if (!next || (!next.builtInDefault && !next.ephemeral && !engine.namedProfiles)) throw Error('Unknown profile');
    if (next.profileId !== profile.profileId) {
      await engine.hibernateInactiveProfiles(id);
      tab = undefined;
      profile = next;
      await preferences();
      if (!profile.ephemeral) await storage.set('profile', id);
    }
    if (!tab) await visit(home());
    panel = undefined;
  }

  function profilePanel() {
    const title = site.title;
    const actions = [], forms = [];
    if (engine.namedProfiles) forms.push({ key: 'name', fields: [field('label', 'Profile name')],
      submit: action('create', 'Add profile', 'plus') });
    if (engine.privateProfiles) actions.push(action('private', 'Private session', 'incognito'));
    return { title: title + ' profiles', actions, forms, rows: profiles.map(row => {
      const payload = { id: row.profileId };
      const current = row.profileId === profile.profileId;
      const actions = [action('choose', current ? 'Return' : 'Use profile', 'user', payload,
        { disabled: !row.builtInDefault && !row.ephemeral && !engine.namedProfiles })];
      if (!row.builtInDefault) actions.push(action('delete', 'Remove', 'trash', payload,
        { danger: true, confirmation: 'Remove the ' + title + ' profile ' + row.label + ' and its site data?' }));
      return { key: row.profileId, title: row.label, detail: row.ephemeral ? 'Private' : current ? 'Current' : '', actions };
    }) };
  }

  function snapshot() {
    const profileId = profile.profileId;
    const unavailable = !tab || !!tab.crashed;
    const profileAction = action('profiles', 'Profile · ' + profile.label, profile.ephemeral ? 'incognito' : 'user');
    const account = tab?.authenticated === false
      ? action('signIn', 'Sign in for watch history and available video quality', 'user', {}, { emphasis: true })
      : tab?.authenticated === true ? action('profiles', 'Signed in · Switch profile', 'user') : action('account', 'Account', 'user');
    const back = action('back', 'Back', 'back', {}, { disabled: unavailable || !tab?.canGoBack });
    const close = panel ? action('dismiss', 'Return to page', 'back') : !back.disabled ? back : undefined;
    const forward = action('forward', 'Forward', 'forward', {}, { disabled: unavailable || !tab?.canGoForward });
    const reload = action('reload', unavailable ? 'Restore page' : 'Reload', 'reload');
    const host = tab && new URL(tab.url).hostname;
    const rules = filters?.snapshot();
    const status = !tab || !rules?.count ? 'unavailable' : tab.adblockPaused ? 'paused' : 'active';
    const shield = status === 'active' ? 'shield' : 'shield-off';
    const layout = mode();
    const video = tab?.video;
    const quality = video?.status ?? 'unavailable';
    const shader = action('videoShaders', quality === 'protected' ? 'Protected video' : video?.spatial ? 'Video shaders and headset' : 'Video shaders',
      'shader', { tabId: tab?.tabId }, { pressed: !!video?.target, disabled: quality !== 'available' && !video?.spatial,
        disabledReason: quality === 'protected' ? 'This video is protected. Showing the original picture.' :
          quality !== 'available' && !video?.spatial ? 'Video enhancement is unavailable.' : undefined });
    const preferences = [
      ...layouts.filter(value => value !== layout).map(value => action('contentMode',
        value === 'desktop' ? 'Request desktop site' : value === 'mobile' ? 'Request mobile site' : 'Touch browsing with full player',
        value === 'desktop' ? 'desktop' : 'mobile', { mode: value, tabId: tab?.tabId })),
      override && action('contentMode', 'Use device default', 'reload', { mode: 'auto', tabId: tab?.tabId }),
      action('original', original ? 'Enable page enhancements' : 'Restore original page', 'theater', { tabId: tab?.tabId, original: !original }),
    ].filter(Boolean);
    const sections = [
      { label: site.title, actions: [account] },
      { label: 'Browse', actions: [action('home', 'Home', 'home'), action('following', site.following, 'play'),
        action('history', 'Watch history', 'history'), forward, reload] },
      { label: 'Page layout', actions: preferences },
      { label: 'Content filters · ' + status, actions: [
        tab && rules?.count && action('toggleFilter', tab.adblockPaused ? 'Resume blocking on ' + host : 'Pause blocking on ' + host,
          shield, { site: host, tabId: tab.tabId }, { pressed: !tab.adblockPaused, input: 'switch' }),
        action('filters', 'Filter subscriptions', shield, {}, { disabled: !rules }),
      ].filter(Boolean) },
      { label: 'Site data', actions: [profileAction] },
    ];
    const controls = {
      leading: [back, forward, reload],
      primary: { key: 'search-' + profileId, fields: [field('query', 'Search ' + site.title + ' or paste a video link')],
        submit: action('go', 'Go', 'search') },
      actions: [account, ...sections[1].actions, ...preferences, profileAction],
      chrome: {
        mode: 'site-workspace', title: site.title, contentMode: layout, primaryActions: [back], overflowSections: sections,
        mediaAccessory: { status: quality, shaderActive: !!video?.target, spatialCaptureAvailable: !!video?.spatial, action: shader },
        back: close, activeSheet: panel === 'filters' ? 'shields' : panel ?? (unavailable ? 'recovery' : undefined),
      },
    };
    if (panel === 'profiles') controls.panel = profilePanel();
    else if (panel === 'filters' && rules) controls.panel = subscriptionPanel(rules, context.locale);
    else if (unavailable) controls.panel = { title: 'Page stopped responding', actions: [reload, profileAction], rows: [] };
    return { controls, activeProfileId: profileId, profiles, tabs: tab ? [tab] : [], activeTabId: tab?.tabId,
      bookmarks: [], history: [], downloads: [] };
  }

  await preferences();
  await visit(site.initialMedia ? site.address(site.initialMedia, mode()) : home());
  return {
    async getSnapshot() {
      if (disposed) throw Error('Site closed');
      filters?.tick();
      if (tab && !tab.crashed && !panel) {
        const { view, popups } = await engine.readTab(tab.tabId);
        tab = view;
        // Hosts without a synchronous new-window delegate still keep one renderer.
        if (popups.length && !tab.crashed) await visit(site.address(popups[0], mode()));
      }
      return snapshot();
    },
    async executeAction(id, input = {}) {
      if (disposed) throw Error('Site closed');
      if (Object.hasOwn(links(), id)) await visit(links()[id]);
      else if (id === 'go') await visit(site.address(String(input.query ?? ''), mode()));
      else if (id === 'dismiss') panel = undefined;
      else if (id === 'profiles') panel = 'profiles';
      else if (id === 'choose' && panel === 'profiles') await selectProfile(input.id);
      else if (id === 'delete' && panel === 'profiles') {
        if (input.id === 'default') throw Error('Cannot remove the default profile');
        if (profile.profileId === input.id) await selectProfile('default');
        await engine.deleteProfile(input.id);
        profiles = await engine.listProfiles();
        panel = 'profiles';
      } else if ((id === 'create' || id === 'private') && panel === 'profiles') {
        const ephemeral = id === 'private';
        const added = await engine.ensureProfile(identity(), { label: ephemeral ? 'Private' : input.label, ephemeral });
        profiles = await engine.listProfiles();
        await selectProfile(added.profileId);
      } else if (id === 'filters' && filters) panel = 'filters';
      else if (id === 'subscription' && filters && panel === 'filters') await filters.update(input.id, input.remove === true);
      else if (id === 'contentMode' && input.tabId === tab?.tabId) await changeLayout(input.mode);
      else if (id === 'original' && input.tabId === tab?.tabId && typeof input.original === 'boolean') await changeLayout(undefined, input.original);
      else if (id === 'toggleFilter' && tab && tab.tabId === input.tabId && new URL(tab.url).hostname === input.site && filters?.snapshot().count) {
        tab = await engine.setDomainShields(tab.tabId, { adblockPaused: !tab.adblockPaused });
        await engine.controlTab(tab.tabId, 'reload');
      } else if (id === 'reload' && (!tab || tab.crashed)) await visit(tab?.url ?? home());
      else if (['back', 'forward', 'reload'].includes(id) && tab) {
        await engine.controlTab(tab.tabId, id);
        panel = undefined;
      } else throw Error('Unknown site action');
      return snapshot();
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      filters?.close();
      if (tab) await engine.closeTab(tab.tabId);
    },
  };
}
