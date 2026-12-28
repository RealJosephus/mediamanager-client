// @ts-check

/** @param {unknown} raw @param {string} key @param {string} name @param {unknown} selected */
export function localeChoices(raw, key, name, selected) {
  if (!Array.isArray(raw)) throw Error('response');
  /** @type {Map<string, string>} */
  const options = new Map();
  for (const row of raw) {
    const id = row?.[key], label = row?.[name];
    if (typeof id === 'string' && id.trim() && typeof label === 'string' && label.trim() && !options.has(id)) options.set(id, label);
  }
  if (!options.size) throw Error('response');
  if (typeof selected === 'string' && selected.trim() && !options.has(selected)) options.set(selected, selected);
  return Array.from(options, ([value, label]) => ({ value, label }));
}


const languages = new Map([
  ['UICulture', { source: 'Options', code: 'Value', name: 'Name' }],
  ['PreferredMetadataLanguage', { source: 'Cultures', code: 'TwoLetterISOLanguageName', name: 'DisplayName' }],
  ['MetadataCountryCode', { source: 'Countries', code: 'TwoLetterISORegionName', name: 'DisplayName' }],
]);

/** @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {import('./media-browser-admin.mjs').Settings} settings */
export async function serverLanguages(request, settings) {
  /** @type {import('./media-browser-admin.mjs').PolicyControls} */
  const controls = new Map();
  await Promise.all(Array.from(languages, async ([key, { source, code, name }]) => {
    if (!Object.hasOwn(settings, key)) return;
    const value = settings[key];
    if (value != null && typeof value !== 'string') throw Error('response');
    const choices = localeChoices(await (await request('Localization/' + source)).json(), code, name, value);
    controls.set(key, { kind: 'select', required: false, options: value ? choices : [
      { value: '', label: 'None', labelKey: 'server:choice_None' }, ...choices,
    ] });
  }));
  return controls;
}

export const commonModes = /** @type {const} */ (['Default', 'Always', 'OnlyForced', 'None', 'Smart']);
export const orderedSubtitleModes = /** @type {const} */ ([...commonModes, 'HearingImpaired']);

/** @param {unknown} raw */
export function languageOrder(raw) {
  if (raw == null) return [];
  if (typeof raw !== 'string') throw Error('response');
  return Array.from(new Set(raw.split(',').map(code => code.trim()).filter(Boolean)));
}

/** @param {unknown} raw @param {boolean} short */
export function trackLanguages(raw, short) {
  if (!Array.isArray(raw)) throw Error('response');
  const field = short ? 'TwoLetterISOLanguageName' : 'ThreeLetterISOLanguageName';
  const choices = localeChoices(raw, field, 'DisplayName', undefined);
  /** @type {Map<string, Set<string>>} */
  const aliases = new Map();
  for (const row of raw) {
    const code = row?.[field];
    if (typeof code !== 'string' || !code.trim()) continue;
    const names = aliases.get(code) ?? new Set();
    for (const value of [row.TwoLetterISOLanguageName, row.ThreeLetterISOLanguageName, row.DisplayName, row.Name,
      ...Array.isArray(row.ThreeLetterISOLanguageNames) ? row.ThreeLetterISOLanguageNames : []]) {
      if (typeof value === 'string' && value.trim()) names.add(value.trim());
    }
    aliases.set(code, names);
  }
  const options = choices.map(row => ({ ...row, keywords: Array.from(aliases.get(row.value) ?? []).join(' ') }));
  return {
    labels: new Map(options.map(row => [row.value, row.label])),
    /** @param {unknown} selected */
    choices(selected) {
      const result = [...options];
      for (const code of new Set(Array.isArray(selected) ? selected : [selected])) {
        if (code != null && typeof code !== 'string') throw Error('response');
        if (!code || aliases.has(code)) continue;
        const known = options.find(row => aliases.get(row.value)?.has(code));
        result.push({ value: code, label: known ? known.label + ' (' + code + ')' : code, keywords: known?.keywords ?? code });
      }
      return result;
    },
  };
}

/** @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {Record<string, unknown>} configuration @param {boolean} short @param {() => Promise<boolean>} [accessibleCaptions] */
export async function accountLanguages(request, configuration, short, accessibleCaptions) {
  /** @type {import('./media-browser-admin.mjs').PolicyControls} */
  const controls = new Map();
  const fields = ['AudioLanguagePreference', 'SubtitleLanguagePreference'];
  if (short && Object.hasOwn(configuration, 'SubtitleMode') && (!accessibleCaptions || await accessibleCaptions())) {
    controls.set('SubtitleMode', { kind: 'select', required: true,
      options: orderedSubtitleModes.map(value => ({ value, label: value, labelKey: 'server:choice_' + value })) });
  }
  if (!fields.some(key => Object.hasOwn(configuration, key)) && !Object.hasOwn(configuration, 'EnableNextEpisodeAutoPlay')) return controls;
  const languages = trackLanguages(await (await request('Localization/Cultures')).json(), short);
  for (const key of fields) {
    if (!Object.hasOwn(configuration, key)) configuration[key] = undefined;
    const options = languages.choices(short ? languageOrder(configuration[key]) : configuration[key]);
    if (short) {
      if (options.some(row => row.value.includes(',') || row.value.trim() !== row.value)) throw Error('response');
      controls.set(key, { kind: 'multiselect', ordered: true, required: false, options });
      continue;
    }
    controls.set(key, { kind: 'select', required: false, options: [
      { value: '', label: 'Any language', labelKey: 'server:choice_AnyLanguage' }, ...options,
    ] });
  }
  return controls;
}
