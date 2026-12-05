import common from './en-US/common.json' with { type: 'json' };
import player from './en-US/player.json' with { type: 'json' };

export const english = { common, player };
type Namespace = keyof typeof english;
export type MessageKey = { [N in Namespace]: `${N}:${keyof typeof english[N] & string}` }[Namespace];

export const messageFields = {
  'player:numberedTrack': ["number"],
  'player:milliseconds': ["value"],
} as const satisfies Partial<Record<MessageKey, readonly string[]>>;
