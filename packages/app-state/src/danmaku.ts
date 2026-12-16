import type { DanmakuFilterRule, DanmakuMatches } from '@mediamanager/plugin-sdk';

export function automaticCommentMatch(result: DanmakuMatches) {
  return result.matches.length === 1 && (result.exact || result.verifiedMetadata) ? result.matches[0] : undefined;
}

export interface CommentLayout {
  opacity: number;
  fontScale: number;
  area: number;
  speed: number;
}

export const commentDefaults: CommentLayout = { opacity: 100, fontScale: 1, area: 100, speed: 1 };
export const commentOptions = {
  opacity: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
  fontScale: [.75, 1, 1.25, 1.5],
  area: [25, 50, 75, 100],
  speed: [.5, .75, 1, 1.25, 1.5, 2],
} as const;
export type LayoutKey = keyof CommentLayout;
export const layoutKeys = Object.keys(commentOptions) as LayoutKey[];
export function layoutLabel(key: LayoutKey, value: number) {
  return key === 'opacity' || key === 'area' ? value + '%' : value + '×';
}

export interface DanmakuSettings {
  rules: DanmakuFilterRule[];
  offset: number;
  layout?: CommentLayout;
  unmaskControls?: boolean;
  unmaskFixed?: boolean;
}

export function commentMaskMode(settings: DanmakuSettings, controlsVisible: boolean) {
  if (controlsVisible && settings.unmaskControls !== false) return 'off';
  return settings.unmaskFixed === false ? 'all' : 'scroll';
}
export const commentPreferenceKey = 'comment-settings';
export const delayLimit = 600;
export const validOffset = (offset: number) => Number.isInteger(offset * 10) && Math.abs(offset) <= delayLimit;
export const stepOffset = (offset: number, step: number) =>
  Math.max(-delayLimit, Math.min(delayLimit, Math.round((offset + step) * 10) / 10));
export const initialDanmakuSettings: DanmakuSettings = { rules: [], offset: 0 };
export const kinds = ['keyword', 'regex', 'source', 'mode', 'below-level'] as const;
export const modes = ['scroll', 'top', 'bottom'] as const;

export class InvalidRule extends Error {
  readonly number: number;
  constructor(index: number) { super('filter'); this.number = index + 1; }
}

export function readSettings(raw: unknown): DanmakuSettings {
  const data = raw as Partial<DanmakuSettings> | null;
  if (!data || !Array.isArray(data.rules) || typeof data.offset !== 'number' || !validOffset(data.offset)) throw new Error('filter');
  if (data.rules.length > 64) throw new InvalidRule(64);
  const rules = data.rules.map((rule, index) => {
    if (!rule || !kinds.includes(rule.kind) || typeof rule.enabled !== 'boolean'
      || typeof rule.pattern !== 'string' || !rule.pattern.trim() || rule.pattern.length > 256) throw new InvalidRule(index);
    const pattern = rule.pattern.trim();
    if (rule.kind === 'regex') {
      try { new RegExp(pattern, 'i'); } catch { throw new InvalidRule(index); }
    }
    if (rule.kind === 'mode' && !modes.some(mode => mode === pattern)) throw new InvalidRule(index);
    if (rule.kind === 'below-level' && !/^\d+$/.test(pattern)) throw new InvalidRule(index);
    return { id: String(index), kind: rule.kind, enabled: rule.enabled, pattern };
  });
  const result: DanmakuSettings = { rules, offset: data.offset };
  for (const key of ['unmaskControls', 'unmaskFixed'] as const) {
    if (typeof data[key] === 'boolean') result[key] = data[key];
  }
  if (data.layout !== undefined) {
    const layout = { ...commentDefaults };
    for (const key of layoutKeys) {
      const value = data.layout?.[key];
      if (!commentOptions[key].some(item => item === value)) throw Error('filter');
      layout[key] = value;
    }
    result.layout = layout;
  }
  return result;
}

export function restoreComments(saved?: string | null) {
  try { return saved ? readSettings(JSON.parse(saved)) : initialDanmakuSettings; }
  catch { return initialDanmakuSettings; }
}

// File transfers exchange rules and timing only. Appearance and masking stay local.
export function ruleFile(settings: DanmakuSettings) {
  return JSON.stringify({ rules: settings.rules, offset: settings.offset }, null, 2);
}

export class InvalidRuleFile extends Error {
  readonly line: number;
  constructor(line: number) { super('filter'); this.line = line; }
}

// Hermes, JavaScriptCore and V8 differ in whether a JSON syntax error
// includes a position. Locate the first invalid token without quoting private
// filter text or relying on the language of the engine's error message.
function invalidJsonLine(source: string) {
  const token = /[ \t\r\n]+|"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?|true|false|null|[{}\[\],:]/y;
  const stack: string[] = [];
  let expect: 'value' | 'key' | 'colon' | 'after' | 'firstKey' | 'firstValue' = 'value';
  let at = 0;
  while (at < source.length) {
    const part = token.exec(source)?.[0];
    if (!part) break;
    if (/^\s/.test(part)) { at = token.lastIndex; continue; }
    const parent = stack[stack.length - 1];
    if (expect === 'after' || expect === 'firstKey' || expect === 'firstValue') {
      if (part === parent) { stack.pop(); expect = 'after'; at = token.lastIndex; continue; }
      if (expect === 'after') {
        if (part !== ',' || !parent) break;
        expect = parent === '}' ? 'key' : 'value';
        at = token.lastIndex;
        continue;
      }
    }
    if (expect === 'firstKey' || expect === 'key') {
      if (part[0] !== '"') break;
      expect = 'colon';
    } else if (expect === 'colon') {
      if (part !== ':') break;
      expect = 'value';
    } else if (part === '{') { stack.push('}'); expect = 'firstKey'; }
    else if (part === '[') { stack.push(']'); expect = 'firstValue'; }
    else if (part === '}' || part === ']' || part === ',' || part === ':') break;
    else expect = 'after';
    at = token.lastIndex;
  }
  return source.slice(0, at).split(/\r\n?|\n/).length;
}

export function previewRules(text: string, layout?: CommentLayout) {
  const json = text.replace(/^\uFEFF/, '');
  let parsed: unknown;
  try { parsed = JSON.parse(json); }
  catch { throw new InvalidRuleFile(invalidJsonLine(json)); }
  const { rules, offset } = readSettings(parsed);
  return { rules, offset, layout };
}

export function danmakuError(reason: unknown) {
  switch (reason instanceof Error ? reason.message : reason) {
    case 'filter': return 'danmaku:invalidFilter';
    case 'xml': return 'danmaku:badXml';
    case 'size': return 'danmaku:tooLarge';
    case 'unauthorized': case 'forbidden': return 'danmaku:access';
    case 'address': return 'danmaku:badAddress';
    case 'query': return 'danmaku:shortQuery';
    default: return 'danmaku:failed';
  }
}

// Serialize rapid edits independently of the movie clock. A retired worker is
// kept only until its last preference write has reached SQLite.
export function commentWrites() {
  let current = Promise.resolve();
  let generation = 0;
  return {
    save(settings: DanmakuSettings, write: (value: string) => Promise<void>, complete: (ok: boolean) => void) {
      const id = ++generation;
      const data = JSON.stringify(readSettings(settings));
      current = current.then(async () => {
        if (id !== generation) return;
        try { await write(data); if (id === generation) complete(true); }
        catch { if (id === generation) complete(false); }
      });
    },
    flush: () => current,
  };
}
