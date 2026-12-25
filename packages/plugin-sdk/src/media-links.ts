/** A single public media identifier, either the final path segment or a query field.
 * Matching is local. No plugin code is run to decide who may handle a link. */
export interface MediaLinkRule {
  hosts: readonly string[];
  path: string;
  query?: string;
  prefix?: string;
  alphabet: 'digits' | 'alphanumeric' | 'slug';
  length?: number;
  bare?: boolean;
}

export function validMediaLinkRule(value: unknown): value is MediaLinkRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rule = value as Record<string, unknown>;
  return Object.keys(rule).every(key => ['hosts', 'path', 'query', 'prefix', 'alphabet', 'length', 'bare'].includes(key))
    && Array.isArray(rule.hosts) && rule.hosts.length > 0 && rule.hosts.length <= 16
    && rule.hosts.every(host => typeof host === 'string' && host.length <= 253 &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) && !host.endsWith('.localhost'))
    && typeof rule.path === 'string' && rule.path.length <= 256 && /^\/(?:[\w-]+\/)*[\w-]*$/.test(rule.path)
    && (rule.query === undefined ? rule.path.endsWith('/') : typeof rule.query === 'string' && /^[\w-]{1,48}$/.test(rule.query))
    && (rule.prefix === undefined || typeof rule.prefix === 'string' && /^[A-Za-z][\w-]{0,15}$/.test(rule.prefix))
    && (rule.bare === undefined || typeof rule.bare === 'boolean' && (!rule.bare || !!rule.prefix))
    && (rule.length === undefined || typeof rule.length === 'number' && Number.isInteger(rule.length) && rule.length > 0 && rule.length <= 96)
    && (rule.alphabet === 'digits' || rule.alphabet === 'alphanumeric' || rule.alphabet === 'slug');
}

// Keep unrecognized addresses out of federated text search too. A host needs a
// path, port or query marker so dotted titles and filenames remain searchable.
function addressToken(token: string) {
  if (token.includes('//') || /^[a-z][a-z0-9+.-]*:[/\\?]/i.test(token) || /^(?:data|magnet|mailto|blob):/i.test(token)) return true;
  const end = token.search(/[/\\?#]/);
  const authority = (end < 0 ? token : token.slice(0, end)).split('@').at(-1)!;
  if (!authority || (end < 0 && !/:\d+$/.test(authority))) return false;
  return /^(?:localhost|\[[a-f0-9:]+\]|[^.:]+(?:\.[^.:]+)+)(?::\d+)?$/i.test(authority);
}

export function isMediaAddress(text: string) {
  return text.split(/\s+/).some(addressToken);
}

/** Explicit resolver requests only. A pasted address never becomes a federated
 * search term. Require the exact connected origin and a whole path segment. */
export function scopedMediaLink(base: string | undefined, input: string) {
  if (!base || typeof input !== 'string' || input.length > 8192 || !/^https?:\/\/[^/]/i.test(input)
    || /[\\#\s\u0000-\u001f\u007f]/.test(input) || /[?#]/.test(base)) return;
  try {
    const root = new URL(base), url = new URL(input);
    if (url.origin !== root.origin || root.username || root.password || url.username || url.password
      || /%(?:2f|5c|00)/i.test(url.pathname) || url.href.length > 8192) return;
    const prefix = root.pathname.replace(/\/+$/, '');
    if (url.pathname === prefix || url.pathname.startsWith(prefix + '/')) return url.href;
  } catch { return; }
}

function accepts(rule: MediaLinkRule, id: string) {
  if (rule.prefix && !id.startsWith(rule.prefix)) return false;
  const tail = id.slice(rule.prefix?.length ?? 0);
  if (!tail || tail.length > 96 || rule.length && tail.length !== rule.length) return false;
  return (rule.alphabet === 'digits' ? /^[1-9]\d*$/ : rule.alphabet === 'alphanumeric' ? /^[a-zA-Z0-9]+$/ : /^[\w-]+$/).test(tail);
}

/** Only the selected workspace receives the address. Headless searches use the identifier alone. */
export function matchMediaLink(rules: readonly MediaLinkRule[] | undefined, text: string) {
  if (!rules?.length || text.length > 8192) return;
  const value = text.trim();
  if (!isMediaAddress(value)) {
    if (rules.some(rule => rule.bare && accepts(rule, value))) return { id: value, input: value };
    return;
  }
  const links = value.split(/\s+/).filter(addressToken);
  if (links.length !== 1) return;
  const token = links[0]!;
  if (token.includes('\\') || /[\u0000-\u001f]/.test(token)) return;
  const start = token.search(/https?:\/\//i);
  if (start > 0 && /[a-z0-9@/?#=&]/i.test(token.slice(0, start))) return;
  const address = start >= 0 ? token.slice(start) : token.startsWith('//') ? 'https:' + token : 'https://' + token;
  let url: URL;
  try { url = new URL(address); } catch { return; }
  if (url.username || url.password || url.port || !/^https?:\/\/[^/]/i.test(address)) return;
  url.protocol = 'https:';
  for (const rule of rules) {
    if (!rule.hosts.includes(url.hostname)) continue;
    let id: string | undefined;
    if (rule.query) {
      if (url.pathname !== rule.path) continue;
      const values = url.searchParams.getAll(rule.query);
      if (values.length !== 1) continue;
      id = values[0];
    } else if (url.pathname.startsWith(rule.path)) {
      id = url.pathname.slice(rule.path.length).replace(/\/$/, '');
    }
    if (id && accepts(rule, id)) return { id, input: url.href };
  }
}
