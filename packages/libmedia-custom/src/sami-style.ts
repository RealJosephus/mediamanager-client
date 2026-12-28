import { generate, parse, type CssNode } from 'css-tree';

type Style = Record<string, string>;
type Sheet = Map<string, Style>;
type Attributes = Record<string, string>;
export interface SamiStyle {
  name?: string;
  lang?: string;
  rules: Style;
}

const keywords: Record<string, RegExp> = {
  'font-weight': /^(normal|bold|bolder|lighter|[1-9]00)$/,
  'font-style': /^(italic|normal|oblique)$/,
  'text-align': /^(start|end|left|right|center|justify)$/,
  'text-decoration': /^(?:(?:none|underline|line-through|overline)\s*){1,3}$/,
  'vertical-align': /^(baseline|sub|super|middle|top|bottom|text-top|text-bottom)$/,
  'writing-mode': /^(horizontal-tb|vertical-rl|vertical-lr)$/,
  'white-space': /^(normal|pre|pre-wrap|nowrap)$/,
  direction: /^(ltr|rtl)$/,
};
const unquote = (v: string) => v.trim().replace(/^(?:"([^"]*)"|'([^']*)')$/, (_, a, b) => a ?? b);
const color = /^(?:[a-z]+|#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(?:rgb|hsl)a?\([-+.,/\d%\s]+\))$/i;

/** Copy only caption typography. No URLs, selectors, variables, generated
 * content, positioning, transitions or style sheets enter the page. */
function assign(values: Style, key: string, value: string) {
  const lower = value.trim().toLowerCase();
  if (value.length > 256 || !lower || /[\\{};]/.test(value)) return;
  if (key === 'name' || key === 'lang') values[key] = unquote(value);
  else if (Object.hasOwn(keywords, key) && keywords[key]!.test(lower)) values[key] = lower;
  else if (key === 'font-family' && /^[\p{L}\p{M}\d\-_ ,"'()]+$/u.test(value) && !value.includes('(')) values[key] = value;
  else if (key === 'color' || key === 'background-color' || key === 'background') {
    if (color.test(lower)) values[key === 'background' ? 'background-color' : key] = lower;
  } else if (/^(?:margin-(?:top|right|bottom|left)|font-size|line-height|letter-spacing|word-spacing)$/.test(key)) {
    const m = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(pt|px|em|%)?$/.exec(lower);
    if (!m) return;
    const number = Number(m[1]);
    const em = m[2] === '%' ? number / 100 : m[2] === 'pt' ? number / 18 : m[2] === 'px' ? number / 24 : number;
    if (em >= (key === 'font-size' || key === 'line-height' ? 0.1 : -8) && em <= 8) values[key] = em + 'em';
  }
}

function declarations(nodes: Iterable<CssNode>) {
  const style: Style = {};
  for (const node of nodes) {
    if (node.type !== 'Declaration' || node.property.startsWith('--')) continue;
    assign(style, node.property.toLowerCase(), generate(node.value));
  }
  return style;
}

export function samiRules(source: string): Sheet {
  if (source.length > 262144) throw Error('SAMI stylesheet too large');
  const sheet: Sheet = new Map();
  const parsed = parse(source.replace(/<!--|-->/g, ''));
  if (parsed.type !== 'StyleSheet') return sheet;
  for (const rule of parsed.children) {
    if (rule.type !== 'Rule' || rule.prelude.type !== 'SelectorList') continue;
    const values = declarations(rule.block.children);
    for (const selector of rule.prelude.children) {
      if (selector.type !== 'Selector') continue;
      const name = generate(selector).toLowerCase();
      if (!/^(?:[a-z]+|(?:p)?[.#][\w-]{1,128})$/.test(name)) continue;
      sheet.set(name, { ...sheet.get(name), ...values });
      if (sheet.size > 1024) throw Error('Too many SAMI styles');
    }
  }
  return sheet;
}

export function samiStyle(sheet: Sheet, tag: string, attrs: Attributes): SamiStyle {
  const id = '#' + (attrs.id ?? '').toLowerCase(), cls = '.' + (attrs.class ?? '').trim().toLowerCase();
  const style: Style = {};
  if (attrs.color) assign(style, 'color', /^[\da-f]{6}$/i.test(attrs.color) ? '#' + attrs.color : attrs.color);
  if (attrs.face) assign(style, 'font-family', attrs.face);
  if (attrs.dir) assign(style, 'direction', attrs.dir);
  if (attrs.align) assign(style, 'text-align', attrs.align);
  if (attrs.size && /^[-+]?\d+$/.test(attrs.size)) {
    const size = Number(attrs.size) + (/^[-+]/.test(attrs.size) ? 3 : 0);
    style['font-size'] = [0.625, 0.8, 1, 1.125, 1.5, 2, 3][Math.min(7, Math.max(1, size)) - 1] + 'em';
  }
  Object.assign(style, sheet.get(tag), sheet.get(cls), sheet.get(tag + cls), sheet.get(id), sheet.get(tag + id));
  if (attrs.style && attrs.style.length <= 2048) {
    const inline = parse(attrs.style, { context: 'declarationList' });
    if (inline.type === 'DeclarationList') Object.assign(style, declarations(inline.children));
  }
  const { name, lang, ...rules } = style;
  return { name, lang: attrs.lang || lang, rules };
}

export function applySamiStyle(node: HTMLElement, style: SamiStyle) {
  if (style.lang && /^[a-z0-9_-]{1,48}$/i.test(style.lang)) node.lang = style.lang;
  for (const [k, v] of Object.entries(style.rules)) node.style.setProperty(k, v);
}
