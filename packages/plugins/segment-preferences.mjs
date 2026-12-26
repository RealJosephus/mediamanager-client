// @ts-check
/** @typedef {import('../plugin-sdk/src/index.ts').SegmentSettings} Settings */
/** @typedef {import('../plugin-sdk/src/index.ts').ScopedStorage} Storage */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceDisplaySettings} Display */
/** @typedef {Record<string, any>} Row */
const fields = { introSkip: 'IntroSkipMode', outroSkip: 'CreditsSkipMode', commercialSkip: 'CommercialsSkipMode' };
const actions = { never: 'None', ask: 'ShowButton', automatic: 'AutoSkip' };
const defaults = /** @type {const} */ ({ introSkip: 'ask', outroSkip: 'ask', commercialSkip: 'never', previewSkip: 'never', recapSkip: 'never' });
const name = 'segment-actions';

/** @param {unknown} value */
function fromAccount(value) {
  return value === 'AutoSkip' ? 'automatic' : value === 'ShowButton' ? 'ask' : 'never';
}

/** @param {Row} config @param {boolean} variant @param {Storage} [storage] @returns {Promise<Settings>} */
export async function readActions(config, variant, storage) {
  if (variant) return {
    introSkip: config.IntroSkipMode === 'None' ? 'never' : config.IntroSkipMode === 'AutoSkip' ? 'automatic' : 'ask',
    outroSkip: fromAccount(config.CreditsSkipMode), commercialSkip: fromAccount(config.CommercialsSkipMode),
  };
  /** @type {Settings} */
  const settings = { ...defaults };
  try {
    const saved = JSON.parse(await storage?.get(name) ?? '{}');
    for (const key of /** @type {(keyof Settings)[]} */ (Object.keys(defaults))) {
      const value = saved?.[key];
      if (value === 'ask' || value === 'never' || value === 'automatic') settings[key] = value;
    }
  } catch { /* Corrupt or unavailable settings cannot interrupt playback. */ }
  return settings;
}

/** @param {Display} settings @param {Partial<Display>} delta @param {Row} account */
export function actionChanges(settings, delta, account) {
  /** @type {Settings} */
  const device = {};
  for (const key of /** @type {(keyof Settings)[]} */ (Object.keys(defaults))) {
    const value = delta[key];
    if (!Object.hasOwn(delta, key)) continue;
    delete delta[key];
    if (!settings[key] || typeof value !== 'string' || !Object.hasOwn(actions, value)) throw Error('request');
    if (value === settings[key]) continue;
    if (settings.segmentStorage === 'account') {
      const field = fields[/** @type {keyof typeof fields} */ (key)];
      if (!field) throw Error('unsupported');
      account[field] = actions[value];
    } else device[key] = value;
  }
  return device;
}

/** @param {Settings} before @param {Settings} changes @param {Storage} storage @param {AbortSignal} [signal] */
export async function saveActions(before, changes, storage, signal) {
  const update = await readActions({}, false, storage);
  for (const key of /** @type {(keyof Settings)[]} */ (Object.keys(changes))) {
    if (before[key] !== update[key]) throw Error('configuration-changed');
  }
  if (signal?.aborted) throw Error('forbidden');
  await storage.set(name, JSON.stringify({ ...update, ...changes }));
}

/** @param {Display | undefined} display @returns {import('../plugin-sdk/src/index.ts').SourcePlaybackSettings | undefined} */
export function playbackSettings(display) {
  if (!display) return;
  const { skipBackSeconds, skipForwardSeconds, showSubtitlesOnSkipBack, introSkip, outroSkip, previewSkip, commercialSkip, recapSkip } = display;
  return { skipBackSeconds, skipForwardSeconds, showSubtitlesOnSkipBack, introSkip, outroSkip, previewSkip, commercialSkip, recapSkip };
}
