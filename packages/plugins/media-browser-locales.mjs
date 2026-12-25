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
    controls.set(key, { kind: 'select', options: value ? choices : [
      { value: '', label: 'None', labelKey: 'server:choice_None' }, ...choices,
    ] });
  }));
  return controls;
}
