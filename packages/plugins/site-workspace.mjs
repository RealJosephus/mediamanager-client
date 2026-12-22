import { workspaceMessage, localize } from './localize.mjs';
import messages from './site-labels.mjs';
import { subscriptions, subscriptionPanel } from './web-subscriptions.mjs';

const action = (id, label, icon, payload, extra) => ({ id, label, icon, payload, ...extra });
const field = (name, label) => ({ name, label, required: true });
const identity = () => crypto.randomUUID().replace(/-/g, '');

export async function siteWorkspace(site, context) {
  const tr = localize(messages, context.locale);
  const profileName = row => row.builtInDefault ? tr('Default') : row.ephemeral ? tr('Private') : row.label;
  const { storage, webEngine: engine } = context;
  if (!engine) throw workspaceMessage(tr('This site requires a web engine'));
  const filters = await subscriptions(context);
  let profiles = await engine.listProfiles();
  const saved = await storage.get('profile');
  let profile = profiles.find(row => row.profileId === saved && engine.namedProfiles && !row.removalPending) ?? profiles[0];
  if (saved && !profiles.some(row => row.profileId === saved && !row.removalPending)) await storage.delete('profile');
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
    if (disposed) throw workspaceMessage(tr('Site closed'));
    const url = site.layout(input, mode());
    if (!tab || tab.crashed || replace) {
      const next = await engine.openTab({ profileId: profile.profileId, url, contentMode: mode(), originalPage: original });
      try {
        if (tab) await engine.closeTab(tab.tabId);
        if (disposed) throw workspaceMessage(tr('Site closed'));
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
    else throw workspaceMessage(tr('Unsupported site layout'));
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
    if (!next || next.removalPending || (!next.builtInDefault && !next.ephemeral && !engine.namedProfiles)) throw workspaceMessage(tr('Unknown profile'));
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
    if (engine.namedProfiles) forms.push({ key: 'name', fields: [field('label', tr('Profile name'))],
      submit: action('create', tr('Add profile'), 'plus') });
    if (engine.privateProfiles) actions.push(action('private', tr('Private session'), 'incognito'));
    return { title: tr('{site} profiles', { site: title }), actions, forms, rows: profiles.map(row => {
      const payload = { id: row.profileId };
      const current = row.profileId === profile.profileId;
      const actions = [action('choose', current ? tr('Return') : tr('Use profile'), 'user', payload,
        { disabled: !!row.removalPending || !row.builtInDefault && !row.ephemeral && !engine.namedProfiles })];
      if (!row.builtInDefault) actions.push(action('delete', tr('Remove'), 'trash', payload,
        { danger: true, confirmation: tr('Remove the {site} profile {profile} and its site data?', { site: title, profile: profileName(row) }) }));
      return { key: row.profileId, title: profileName(row),
        detail: row.removalPending ? tr('Removal incomplete. Retry deletion.') : row.ephemeral ? tr('Private') : current ? tr('Current') : '', actions };
    }) };
  }

  function snapshot() {
    const profileId = profile.profileId;
    const unavailable = !tab || !!tab.crashed;
    const profileAction = action('profiles', profile.builtInDefault ? tr('Profile') : tr('Profile') + ' · ' + profileName(profile),
      profile.ephemeral ? 'incognito' : 'user');
    const account = tab?.authenticated === false
      ? action('signIn', tr('Sign in for watch history and available video quality'), 'user', {}, { emphasis: true })
      : tab?.authenticated === true ? action('profiles', tr('Signed in · Switch profile'), 'user') : action('account', tr('Account'), 'user');
    const back = action('back', tr('Back'), 'back', {}, { disabled: unavailable || !tab?.canGoBack });
    const close = panel ? action('dismiss', tr('Return to page'), 'back') : !back.disabled ? back : undefined;
    const forward = action('forward', tr('Forward'), 'forward', {}, { disabled: unavailable || !tab?.canGoForward });
    const reload = action('reload', unavailable ? tr('Restore page') : tr('Reload'), 'reload');
    const host = tab && new URL(tab.url).hostname;
    const rules = filters?.snapshot();
    const status = !tab || !rules?.count ? 'unavailable' : tab.adblockPaused ? 'paused' : 'active';
    const shield = status === 'active' ? 'shield' : 'shield-off';
    const layout = mode();
    const video = tab?.video;
    const quality = video?.status ?? 'unavailable';
    const shader = (quality !== 'unavailable' || video?.spatial) ? action('videoShaders', quality === 'protected' ? tr('Protected video') : video?.spatial ? tr('Video shaders and headset') : tr('Video shaders'),
      'shader', { tabId: tab?.tabId }, { pressed: !!video?.target, disabled: quality !== 'available' && !video?.spatial,
        disabledReason: quality === 'protected' ? tr('This video is protected. Showing the original picture.') : undefined }) : undefined;
    const preferences = [
      shader,
      ...layouts.filter(value => value !== layout).map(value => action('contentMode',
        value === 'desktop' ? tr('Request desktop site') : value === 'mobile' ? tr('Request mobile site') : tr('Touch browsing with full player'),
        value === 'desktop' ? 'desktop' : 'mobile', { mode: value, tabId: tab?.tabId })),
      override && action('contentMode', tr('Use device default'), 'reload', { mode: 'auto', tabId: tab?.tabId }),
      action('original', original ? tr('Enable page enhancements') : tr('Restore original page'), 'theater', { tabId: tab?.tabId, original: !original }),
    ].filter(Boolean);
    const sections = [
      { label: site.title, actions: [account] },
      { label: tr('Browse'), actions: [action('home', tr('Home'), 'home'), action('following', tr(site.following), 'play'),
        action('history', tr('Watch history'), 'history'), forward, reload] },
      { label: tr('Page layout'), actions: preferences },
      { label: tr('Content filters') + ' · ' + tr({ unavailable: 'Unavailable', paused: 'Paused', active: 'Active' }[status]), actions: [
        tab && rules?.count && action('toggleFilter', tab.adblockPaused ? tr('Resume blocking on {host}', { host }) : tr('Pause blocking on {host}', { host }),
          shield, { site: host, tabId: tab.tabId }, { pressed: !tab.adblockPaused, input: 'switch' }),
        action('filters', tr('Filter subscriptions'), shield, {}, { disabled: !rules }),
      ].filter(Boolean) },
      { label: tr('Site data'), actions: [profileAction] },
    ];
    const controls = {
      leading: [back, forward, reload],
      primary: { key: 'search-' + profileId, fields: [field('query', tr('Search {site} or paste a video link', { site: site.title }))],
        submit: action('go', tr('Go'), 'search') },
      actions: [account, ...sections[1].actions, ...preferences, profileAction],
      chrome: {
        mode: 'site-workspace', title: site.title, contentMode: layout, primaryActions: [back], overflowSections: sections,
        mediaAccessory: shader && { status: quality, shaderActive: !!video?.target, spatialCaptureAvailable: !!video?.spatial, action: shader },
        back: close, activeSheet: panel === 'filters' ? 'shields' : panel ?? (unavailable ? 'recovery' : undefined),
      },
    };
    if (panel === 'profiles') controls.panel = profilePanel();
    else if (panel === 'filters' && rules) controls.panel = subscriptionPanel(rules, context);
    else if (unavailable) controls.panel = { title: tr('Page stopped responding'), actions: [reload, profileAction], rows: [] };
    return { controls, activeProfileId: profileId, profiles, tabs: tab ? [tab] : [], activeTabId: tab?.tabId,
      bookmarks: [], history: [], downloads: [] };
  }

  await preferences();
  await visit(site.initialMedia ? site.address(site.initialMedia, mode()) : home());
  return {
    async getSnapshot() {
      if (disposed) throw workspaceMessage(tr('Site closed'));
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
      if (disposed) throw workspaceMessage(tr('Site closed'));
      if (Object.hasOwn(links(), id)) await visit(links()[id]);
      else if (id === 'go') await visit(site.address(String(input.query ?? ''), mode()));
      else if (id === 'dismiss') panel = undefined;
      else if (id === 'profiles') panel = 'profiles';
      else if (id === 'choose' && panel === 'profiles') await selectProfile(input.id);
      else if (id === 'delete' && panel === 'profiles') {
        if (input.id === 'default') throw workspaceMessage(tr('Cannot remove the default profile'));
        if (profile.profileId === input.id) await selectProfile('default');
        try { await engine.deleteProfile(input.id); }
        finally {
          profiles = await engine.listProfiles();
          panel = 'profiles';
          if (await storage.get('profile') === input.id) await storage.delete('profile');
        }
      } else if ((id === 'create' || id === 'private') && panel === 'profiles') {
        const ephemeral = id === 'private';
        const added = await engine.ensureProfile(identity(), { label: ephemeral ? 'Private' : input.label, ephemeral });
        profiles = await engine.listProfiles();
        await selectProfile(added.profileId);
      } else if (id === 'filters' && filters) panel = 'filters';
      else if (id === 'subscription' && filters && panel === 'filters') await filters.update(input);
      else if (id === 'contentMode' && input.tabId === tab?.tabId) await changeLayout(input.mode);
      else if (id === 'original' && input.tabId === tab?.tabId && typeof input.original === 'boolean') await changeLayout(undefined, input.original);
      else if (id === 'toggleFilter' && tab && tab.tabId === input.tabId && new URL(tab.url).hostname === input.site && filters?.snapshot().count) {
        tab = await engine.setDomainShields(tab.tabId, { adblockPaused: !tab.adblockPaused });
        await engine.controlTab(tab.tabId, 'reload');
      } else if (id === 'reload' && (!tab || tab.crashed)) await visit(tab?.url ?? home());
      else if (['back', 'forward', 'reload'].includes(id) && tab) {
        await engine.controlTab(tab.tabId, id);
        panel = undefined;
      } else throw workspaceMessage(tr('Unknown site action'));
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
