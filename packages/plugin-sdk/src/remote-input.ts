/** Navigation sent to an explicitly selected receiver. These requests never
 * grant the sender permission to inject input into this host. */
export const sourceRemoteKeys = [
  'up', 'down', 'left', 'right', 'select', 'back', 'home', 'settings', 'search',
  'page-up', 'page-down', 'previous-letter', 'next-letter', 'context', 'osd', 'osd-menu',
  'stats', 'fullscreen', 'guide', 'channel-up', 'channel-down',
] as const;
export type SourceRemoteKey = typeof sourceRemoteKeys[number];
export type SourceRemoteInput =
  | { type: 'remote-key'; key: SourceRemoteKey }
  | { type: 'remote-text'; text: string };
export interface SourceRemoteControls {
  revision: string;
  keys: readonly SourceRemoteKey[];
  text?: boolean;
}

/** Preserve spaces, accents and emoji. Exclude line breaks, control sequences
 * and malformed UTF-16 that would change in transit. */
export function validRemoteText(text: unknown): text is string {
  return typeof text === 'string' && text.length > 0 && text.length <= 512 &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u.test(text);
}
