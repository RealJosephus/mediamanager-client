import type { QualityOption, SourcePreparedStream, SourceQualityTier } from '@mediamanager/plugin-sdk';

export type QualityNetwork = 'standard' | 'metered';
export type QualityDefaults = {
  network: QualityNetwork | 'automatic';
  standardVideo: SourceQualityTier | 'source';
  meteredVideo: SourceQualityTier | 'source';
  standardMusic: SourceQualityTier | 'source';
  meteredMusic: SourceQualityTier | 'source';
};

export const defaultQualitySettings: QualityDefaults = {
  network: 'automatic', standardVideo: 'source', meteredVideo: 'source', standardMusic: 'source', meteredMusic: 'source',
};

export const qualityTiers = ['source', 'original', 'ultra', 'high', 'medium', 'low'] as const;
export const qualityNetworks = ['automatic', 'standard', 'metered'] as const;
export const qualityFields = ['standardVideo', 'meteredVideo', 'standardMusic', 'meteredMusic'] as const;

const tierLabels = { source: 'Source default', original: 'Original', ultra: 'Ultra', high: 'High', medium: 'Medium', low: 'Low' };
const tierKeys = {
  source: 'library:tierSource', original: 'library:tierOriginal', ultra: 'library:tierUltra',
  high: 'library:tierHigh', medium: 'library:tierMedium', low: 'library:tierLow',
} as const;
const networkLabels = { automatic: 'Detect automatically', standard: 'Wi-Fi or Ethernet', metered: 'Cellular or metered' };
const networkKeys = {
  automatic: 'library:networkAuto', standard: 'library:networkStandard', metered: 'library:networkMetered',
} as const;
const labels = { standardVideo: 'Video on Wi-Fi or Ethernet', meteredVideo: 'Video on cellular or metered networks',
  standardMusic: 'Music on Wi-Fi or Ethernet', meteredMusic: 'Music on cellular or metered networks' };
const fieldKeys = {
  standardVideo: 'library:standardVideo', meteredVideo: 'library:meteredVideo',
  standardMusic: 'library:standardMusic', meteredMusic: 'library:meteredMusic',
} as const;

export type QualityLabelKey =
  | 'library:networkType'
  | typeof fieldKeys[keyof typeof fieldKeys]
  | typeof networkKeys[keyof typeof networkKeys]
  | typeof tierKeys[keyof typeof tierKeys];

export const qualitySettings: readonly { key: keyof QualityDefaults; label: string; labelKey: QualityLabelKey;
  choices: { value: string; label: string; labelKey: QualityLabelKey }[] }[] = [
  { key: 'network', label: 'Network type', labelKey: 'library:networkType',
    choices: qualityNetworks.map(value => ({ value, label: networkLabels[value], labelKey: networkKeys[value] })) },
  ...qualityFields.map(key => ({ key, label: labels[key], labelKey: fieldKeys[key],
    choices: qualityTiers.map(value => ({ value, label: tierLabels[value], labelKey: tierKeys[value] })) })),
];

export function parseQualityDefaults(value: unknown): QualityDefaults {
  if (!value || typeof value !== 'object') throw Error('Invalid quality preferences');
  const data = value as QualityDefaults;
  if (!qualityNetworks.includes(data.network) || qualityFields.some(key => !qualityTiers.includes(data[key])))
    throw Error('Invalid quality preferences');
  return { network: data.network, standardVideo: data.standardVideo, meteredVideo: data.meteredVideo,
    standardMusic: data.standardMusic, meteredMusic: data.meteredMusic };
}

export async function playbackTier(settings: QualityDefaults, media: 'Video' | 'Music',
  detect?: () => Promise<QualityNetwork | undefined>): Promise<SourceQualityTier | undefined> {
  const standard = settings[`standard${media}`], metered = settings[`metered${media}`];
  // Do not request network information when it cannot affect this decision.
  const network = standard === metered ? 'standard' : settings.network !== 'automatic' ? settings.network
    : await detect?.().catch(() => undefined);
  const preference = network === 'metered' ? metered : network === 'standard' ? standard : 'source';
  return preference === 'source' ? undefined : preference;
}

export function browserQualityNetwork(client: unknown): QualityNetwork | undefined {
  const hint = (client as { connection?: { type?: string; saveData?: boolean; metered?: boolean } }).connection;
  if (hint?.saveData || hint?.metered || hint?.type === 'cellular') return 'metered';
  if (hint?.type === 'wifi' || hint?.type === 'ethernet' || hint?.metered === false) return 'standard';
}

/** Separate video IDs can be chosen before opening a decoder, with no second source negotiation. */
export function preferredSeparateVideo<T extends SourcePreparedStream>(stream: T, tier?: SourceQualityTier): T {
  if (!tier || !stream.separateVideo?.length) return stream;
  const ids = new Set(stream.separateVideo.map(entry => entry.qualityId));
  const options = stream.qualities.filter(option => ids.has(option.id));
  const target = tier === 'original' ? options.find(option => option.original) : matchingTier(options, tier);
  return target ? { ...stream, selectedQualityId: target.id } : stream;
}

export function matchingTier(options: readonly QualityOption[], tier: SourceQualityTier) {
  const order = qualityTiers.slice(qualityTiers.indexOf(tier));
  for (const candidate of order) {
    const matches = options.filter(option => option.tierHint === candidate);
    if (matches.length) return matches.reduce((best, item) => (item.bitrate ?? Infinity) < (best.bitrate ?? Infinity) ? item : best);
  }
}
