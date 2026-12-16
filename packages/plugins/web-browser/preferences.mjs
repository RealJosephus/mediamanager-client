import { workspaceMessage } from '../localize.mjs';

export const defaults = {
  startup: 'restore', home: '', homeButton: 'hidden', address: 'auto',
  bookmarksBar: false, suggestions: true, shortcuts: true, visits: true,
  newTabBookmarks: true, newTabHistory: true,
  siteVersion: 'auto', mobileAgent: '', desktopAgent: '',
  memory: 'balanced', energy: 'low', preload: 'standard', hardware: true,
};
const options = {
  startup: ['restore', 'new', 'home'],
  homeButton: ['hidden', 'before', 'after'],
  address: ['auto', 'host', 'full'],
  siteVersion: ['auto', 'mobile', 'desktop'],
  memory: ['off', 'moderate', 'balanced', 'maximum'],
  energy: ['off', 'low', 'unplugged'],
  preload: ['off', 'standard', 'extended'],
};

export function preference(values, key, value, tr) {
  if (!Object.hasOwn(defaults, key)) throw workspaceMessage(tr('unknownAction'));
  if (key === 'mobileAgent' || key === 'desktopAgent') {
    if (typeof value !== 'string' || value.length > 2048 || /[^\x20-\x7e]/.test(value)) throw workspaceMessage(tr('invalidAgent'));
    value = value.trim();
  } else if (key === 'home') {
    try {
      value = value.trim();
      if (value) {
        const url = new URL(value);
        if (!/^https?:$/.test(url.protocol) || url.username || url.password || !url.hostname ||
          value.length > 32768 || !/^https?:\/\/[^/\s]/i.test(value)) throw new Error();
        value = url.href;
      }
    } catch { throw workspaceMessage(tr('invalidAddress')); }
  } else if (Object.hasOwn(options, key) ? !options[key].includes(value) : typeof value !== 'boolean') {
    throw workspaceMessage(tr('unknownAction'));
  }
  return { ...values, [key]: value };
}

export function browserPreferences(ui, tr, profileId, engines, manage) {
  const values = ui.preferences;
  const set = (key, value, label) => ({ id: 'preference', label, payload: { key, value, profileId } });
  const toggle = (key, label) => ({ ...set(key, !values[key], label), input: 'switch', pressed: values[key] });
  const select = (key, label, labels, detail) => ({ label, detail, choices: options[key].map((value, i) =>
    ({ ...set(key, value, labels[i]), pressed: values[key] === value })) });
  const link = name => manage.find(action => action.payload?.name === name);
  const bar = { ...toggle('bookmarksBar', tr('bookmarksBar')), icon: 'bookmark', shortcut: 'Ctrl+Shift+B' };
  const advanced = [link('scripts'), link('extensions')].filter(Boolean);
  const identity = mode => {
    const key = mode + 'Agent';
    const original = ui.userAgents[mode];
    return { agent: { label: tr(key), original, value: values[key] || original, invalid: tr('invalidAgent'),
      reset: tr('restoreAgent'), cancel: tr('cancel'), submit: set(key, undefined, tr('save')) } };
  };
  return {
    settingsId: ui.settingsId, title: tr('settings'), bar,
    home: { id: 'home', label: tr('home'), icon: 'home', shortcut: 'Alt+Home' },
    homeButton: values.homeButton, address: values.address, suggestions: values.suggestions,
    newTabBookmarks: values.newTabBookmarks, newTabHistory: values.newTabHistory,
    sections: [
      { label: tr('general'), icon: 'settings', items: [
        select('startup', tr('onStartup'), [tr('restoreSession'), tr('newTab'), tr('home')]),
        { label: tr('homePage'), field: { value: values.home, placeholder: tr('newTab'), submit: set('home', undefined, tr('save')) } },
        select('homeButton', tr('homeButton'), [tr('hidden'), tr('beforeBack'), tr('afterReload')]),
        link('profiles'), link('downloads'),
      ].filter(Boolean) },
      { label: tr('search'), icon: 'search', items: [
        { label: tr('searchEngine'), choices: engines },
        toggle('suggestions', tr('addressSuggestions')),
        select('address', tr('addressDisplay'), [tr('automatic'), tr('hostOnly'), tr('fullAddress')]),
      ] },
      { label: tr('appearance'), icon: 'desktop', items: [
        bar, toggle('shortcuts', tr('newTabShortcuts')), toggle('newTabBookmarks', tr('newTabBookmarks')),
        toggle('newTabHistory', tr('newTabHistory')),
      ] },
      { label: tr('siteVersion'), icon: 'mobile', items: [
        select('siteVersion', tr('preferredVersion'), [tr('automatic'), tr('mobileSite'), tr('desktopSite')]),
        ...(ui.userAgents ? [identity('mobile'), identity('desktop')] : []),
      ] },
      ...(ui.performance ? [{ label: tr('performance'), icon: 'moon', items: [
        select('memory', tr('memorySaver'), [tr('disabled'), tr('moderate'), tr('balanced'), tr('maximum')], tr('memoryHint')),
        ui.performance.battery && select('energy', tr('energySaver'), [tr('disabled'), tr('lowBattery'), tr('unplugged')],
          ui.performance.saving ? tr('savingEnergy') : tr('energyHint')),
        ui.performance.preload && !ui.ephemeral && select('preload', tr('preloadPages'),
          [tr('disabled'), tr('standard'), tr('extended')], tr('preloadHint')),
        ui.performance.hardware && toggle('hardware', tr('hardwareAcceleration')),
      ].filter(Boolean) }] : []),
      ...(ui.languages ? [{ label: tr('languages'), icon: 'globe', items: [
        { languages: ui.languages, submit: { id: 'languages', label: tr('languages') } },
      ] }] : []),
      { label: tr('privacyAndData'), icon: 'shield', items: [
        toggle('visits', tr('saveHistory')), link('filters'), link('permissions'), link('privacy'),
      ].filter(Boolean) },
      ...(advanced.length ? [{ label: tr('advanced'), icon: 'script', items: advanced }] : []),
    ],
  };
}
