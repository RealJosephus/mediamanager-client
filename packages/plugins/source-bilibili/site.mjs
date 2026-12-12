const home = 'https://www.bilibili.com/';
const links = {
  home, following: 'https://t.bilibili.com/', history: home + 'history',
  signIn: 'https://passport.bilibili.com/login?gourl=' + encodeURIComponent(home),
};
const action = (id, label, payload, disabled = false) => ({ id, label, payload, disabled });
const field = (name, label) => ({ name, label, required: true });
const identity = () => crypto.randomUUID().replace(/-/g, '');

function address(input) {
  const value = input.trim();
  if (!value) throw Error('Enter a search term, a video ID or a Bilibili link');
  if (/^(BV[A-Za-z0-9]{10}|av\d+)$/.test(value)) return home + 'video/' + value + '/';
  if (/^(ep|ss)\d+$/.test(value)) return home + 'bangumi/play/' + value;
  const shared = value.match(/https?:\/\/[^\s]+/i)?.[0];
  if (!shared) {
    if (/^[A-Za-z][\w+.-]*:/.test(value)) throw Error('Enter an HTTPS Bilibili link');
    return 'https://search.bilibili.com/all?keyword=' + encodeURIComponent(value);
  }
  const url = new URL(shared);
  if (!/^(?:b23\.tv|(?:[a-z0-9-]+\.)*bilibili\.com)$/.test(url.hostname)
      || url.username || url.password || url.port) throw Error('Use a Bilibili address');
  url.protocol = 'https:';
  return url.href;
}

export async function openWorkspace(_, { webEngine: engine, storage }) {
  if (!engine) throw Error('This site requires a web engine');
  let profiles = await engine.listProfiles();
  const saved = await storage.get('profile');
  let profile = profiles.find(item => item.profileId === saved && engine.namedProfiles) ?? profiles[0];
  let tab, panel = false, disposed = false;

  async function visit(url) {
    if (disposed) throw Error('Site closed');
    if (!tab || tab.crashed) {
      if (tab) await engine.closeTab(tab.tabId);
      tab = undefined;
      tab = await engine.openTab({ profileId: profile.profileId, url });
    } else tab = await engine.navigateTab(tab.tabId, url);
    panel = false;
  }

  async function selectProfile(id) {
    const next = profiles.find(row => row.profileId === id);
    if (!next) throw Error('Unknown profile');
    if (next !== profile) {
      await engine.hibernateInactiveProfiles(id);
      tab = undefined;
      profile = next;
      if (!profile.ephemeral) await storage.set('profile', id);
    }
    if (!tab) await visit(home);
    panel = false;
  }

  function snapshot() {
    const profileId = profile.profileId;
    const unavailable = !tab || !!tab.crashed;
    const controls = {
      leading: [action('back', 'Back', {}, unavailable || !tab?.canGoBack),
        action('forward', 'Forward', {}, unavailable || !tab?.canGoForward),
        action('reload', unavailable ? 'Restore' : 'Reload')],
      primary: { key: 'search-' + profileId, fields: [field('query', 'Search Bilibili or paste a video link')], submit: action('go', 'Go') },
      actions: [...(tab?.video && !panel ? [{ ...action('videoShaders', tab.video.status === 'protected' ? 'Protected video' : 'Video shaders',
        { tabId: tab.tabId }, tab.video.status !== 'available'), pressed: !!tab.video.target }] : []),
        action('home', 'Home'), action('following', 'Following'), action('history', 'Watch history'),
        action('signIn', 'Sign in'), action('profiles', 'Profile · ' + profile.label)],
    };
    if (panel) {
      controls.panel = { title: 'Bilibili profiles', actions: [], forms: [], rows: profiles.map(row => {
        const payload = { id: row.profileId };
        const actions = [action('choose', row === profile ? 'Return' : 'Use profile', payload,
          !row.builtInDefault && !row.ephemeral && !engine.namedProfiles)];
        if (!row.builtInDefault) actions.push({ ...action('delete', 'Remove', payload),
          confirmation: 'Remove the Bilibili profile ' + row.label + ' and its site data?' });
        return { key: row.profileId, title: row.label, detail: row.ephemeral ? 'Private' : row === profile ? 'Current' : '', actions };
      }) };
      if (engine.namedProfiles) controls.panel.forms.push({ key: 'name', fields: [field('label', 'Profile name')],
        submit: action('create', 'Add profile') });
      if (engine.privateProfiles) controls.panel.actions.push(action('private', 'Private session'));
    } else if (unavailable) {
      controls.panel = { title: 'Page stopped responding', actions: [action('reload', 'Restore page')], rows: [] };
    }
    return { controls, activeProfileId: profileId, profiles, tabs: tab ? [tab] : [], activeTabId: tab?.tabId,
      bookmarks: [], history: [], downloads: [] };
  }

  await visit(home);
  return {
    async getSnapshot() {
      if (disposed) throw Error('Site closed');
      if (tab && !tab.crashed && !panel) {
        const { view, popups } = await engine.readTab(tab.tabId);
        tab = view;
        // A site link opens inside the existing renderer and native back
        // stack. There is never a second playing tab under the new video.
        if (popups.length && !tab.crashed) await visit(address(popups[0]));
      }
      return snapshot();
    },
    async executeAction(id, input = {}) {
      if (disposed) throw Error('Site closed');
      if (Object.hasOwn(links, id)) await visit(links[id]);
      else if (id === 'go') await visit(address(input.query));
      else if (id === 'videoShaders') {
        if (!tab?.video || input.tabId !== tab.tabId || panel) throw Error('Video changed');
        const result = await engine.setFrameCaptureTarget(tab.tabId, tab.video.target ? 'none' : 'webgpu-canvas');
        tab.video = { status: result.protectedContentBypassed ? 'protected' : tab.video.status,
          target: result.active ? 'webgpu-canvas' : undefined };
      }
      else if (id === 'profiles') panel = !panel;
      else if (id === 'choose' && panel) await selectProfile(input.id);
      else if (id === 'delete' && panel) {
        if (input.id === 'default') throw Error('Cannot remove the default profile');
        if (profile.profileId === input.id) await selectProfile('default');
        await engine.deleteProfile(input.id);
        profiles = await engine.listProfiles();
        panel = true;
      } else if ((id === 'create' || id === 'private') && panel) {
        const ephemeral = id === 'private';
        const added = await engine.ensureProfile(identity(), { label: ephemeral ? 'Private' : input.label, ephemeral });
        profiles = await engine.listProfiles();
        await selectProfile(added.profileId);
      } else if (id === 'reload' && (!tab || tab.crashed)) await visit(tab?.url ?? home);
      else if (['back', 'forward', 'reload'].includes(id) && tab) {
        await engine.controlTab(tab.tabId, id);
        panel = false;
      } else throw Error('Unknown site action');
      return snapshot();
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (tab) await engine.closeTab(tab.tabId);
    },
  };
}
