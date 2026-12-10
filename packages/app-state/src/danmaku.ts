import type { DanmakuFilterRule } from '@mediamanager/plugin-sdk';

export interface DanmakuSettings { rules: DanmakuFilterRule[]; offset: number }
export const initialDanmakuSettings: DanmakuSettings = { rules: [], offset: 0 };
export const kinds = ['keyword', 'regex', 'source', 'mode', 'below-level'] as const;
export const modes = ['scroll', 'top', 'bottom'] as const;

export function readSettings(raw: unknown): DanmakuSettings {
  const data = raw as Partial<DanmakuSettings> | null;
  if (!data || !Array.isArray(data.rules) || data.rules.length > 64 || typeof data.offset !== 'number'
    || !Number.isFinite(data.offset)) throw new Error('filter');
  const rules = data.rules.map((rule, index) => {
    if (!rule || !kinds.includes(rule.kind) || typeof rule.enabled !== 'boolean'
      || typeof rule.pattern !== 'string' || !rule.pattern.trim() || rule.pattern.length > 256) throw new Error('filter');
    const pattern = rule.pattern.trim();
    if (rule.kind === 'regex') new RegExp(pattern, 'i');
    if (rule.kind === 'mode' && !modes.some(mode => mode === pattern)) throw new Error('filter');
    if (rule.kind === 'below-level' && !/^\d+$/.test(pattern)) throw new Error('filter');
    return { id: String(index), kind: rule.kind, enabled: rule.enabled, pattern };
  });
  return { rules, offset: data.offset };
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
