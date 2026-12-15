import { parse } from 'acorn';
import type { WebEngineUserscript } from '@mediamanager/plugin-sdk';

export type Pattern = { scheme: string; host: string; path: string };
export type Resource = { name?: string; url: string };
export type ScriptDefinition = WebEngineUserscript & {
  include: Pattern[]; exclude: Pattern[]; resources: Resource[]; namespace: string;
};
const grants = new Set(['none', 'unsafeWindow', 'GM_info', 'GM.info', 'GM_xmlhttpRequest', 'GM.xmlHttpRequest',
  ...['getResourceText', 'getResourceURL', 'getResourceUrl', 'addStyle', 'listValues', 'getValue', 'setValue', 'deleteValue',
    'registerMenuCommand', 'unregisterMenuCommand', 'addValueChangeListener', 'removeValueChangeListener', 'log']
    .flatMap(method => ['GM_' + method, 'GM.' + method])]);

// Script versions often use dates or arbitrarily long numeric components.
// Compare digits as strings to keep their precision. Release > prerelease.
export function newerVersion(previous: string | undefined, candidate: string | undefined) {
  if (!previous) return true;
  if (!candidate || candidate === previous) return false;
  function split(version: string) {
    const text = version.toLowerCase().split('+')[0]!.replace(/^v(?=\d)/, '');
    const [, main = '', tail = ''] = /^([\d.]*)(.*)$/.exec(text)!;
    return { main: main.split('.'), tail: tail.match(/\d+|[^\d.-]+/g) ?? [] };
  }
  function compare(a: string[], b: string[], pad: string) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = (a[i] || pad).replace(/^0+(?=\d)/, ''), y = (b[i] || pad).replace(/^0+(?=\d)/, '');
      if (x === y) continue;
      if (/^\d+$/.test(x) && /^\d+$/.test(y) && x.length !== y.length) return x.length - y.length;
      return x < y ? -1 : 1;
    }
    return 0;
  }
  const old = split(previous), next = split(candidate);
  const diff = compare(next.main, old.main, '0');
  if (diff) return diff > 0;
  if (!next.tail.length || !old.tail.length) return old.tail.length > 0;
  return compare(next.tail, old.tail, '') > 0;
}

function domain(raw: string) {
  if (raw === '*') return raw;
  const wildcard = raw.startsWith('*.');
  const value = wildcard ? raw.slice(2) : raw;
  if (!value || /[\\/?#@%\s*]/.test(value)) throw Error('Invalid script domain');
  const url = new URL('https://' + value);
  if (url.host !== url.hostname || url.hostname !== value.toLowerCase() || url.hostname.endsWith('.')) {
    throw Error('Use a canonical hostname without a port');
  }
  return (wildcard ? '*.' : '') + url.hostname;
}

export function pattern(raw: string): Pattern {
  if (raw === '<all_urls>' || raw === '*') raw = '*://*/*';
  const parts = /^(\*|https?):\/\/([^/]+)(\/[^\s#]*)$/.exec(raw);
  if (!parts || raw.length > 2048) throw Error('Invalid HTTP script match pattern');
  return { scheme: parts[1]!, host: domain(parts[2]!), path: parts[3]! };
}

// This function is also embedded verbatim into child documents. No regex is
// generated from a page address or a pattern supplied by the script author.
export function matchesPage(rule: Pattern, url: URL) {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (rule.scheme !== '*' && rule.scheme + ':' !== url.protocol) return false;
  const host = rule.host;
  if (host !== '*' && (host.startsWith('*.')
    ? url.hostname !== host.slice(2) && !url.hostname.endsWith(host.slice(1)) : url.hostname !== host)) return false;
  const path = url.pathname + url.search;
  const parts = rule.path.split('*');
  if (parts.length === 1) return path === rule.path;
  const first = parts[0]!, last = parts[parts.length - 1]!;
  if (!path.startsWith(first) || !path.endsWith(last)) return false;
  let index = first.length;
  for (let i = 1; i < parts.length - 1; i++) {
    index = path.indexOf(parts[i]!, index);
    if (index < 0) return false;
    index += parts[i]!.length;
  }
  return index + last.length <= path.length;
}

export function allowsConnection(script: ScriptDefinition, page: URL, target: URL) {
  const name = target.hostname.replace(/\.+$/, '');
  return script.connectDomains.some(entry => {
    if (entry === 'self') return page.origin === target.origin;
    const host = entry.replace(/^\*\./, '');
    return host === '*' || name === host || name.endsWith('.' + host);
  });
}

export function scriptUrl(value: string, page?: URL) {
  if (!value || value.length > 32768 || /[\u0000-\u001f\u007f]/.test(value)) throw Error('Invalid script address');
  const url = new URL(value, page);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
    /^(tauri|settings-frame|ipc|asset)\.localhost\.*$/i.test(url.hostname)) throw Error('Invalid script address');
  url.hash = '';
  return url;
}

export function validateBody(code: string) {
  // Parse as a standalone function body before interpolation, without running
  // any part of the program in the player, a worker or a privileged realm.
  parse(code, { ecmaVersion: 'latest', allowReturnOutsideFunction: true, sourceType: 'script', allowHashBang: false });
}

export function describeScript(id: string, code: string, enabled: boolean): ScriptDefinition {
  if (!/^[\da-f]{32}$/.test(id) || typeof code !== 'string' || code.length > 1024 * 1024 ||
    code.includes('\0') || typeof enabled !== 'boolean') throw Error('Invalid script');
  const info = /^\s*\/\/[ \t]*==UserScript==[ \t]*\r?\n([\s\S]*?)^\/\/[ \t]*==\/UserScript==[ \t]*\r?$/m.exec(code);
  if (!info || info[1]!.length > 64 * 1024) throw Error('A UserScript metadata block is required');
  const fields = new Map<string, string[]>();
  for (const line of info[1]!.split(/\r?\n/)) {
    const field = /^\/\/\s*@([\w:-]+)\s+(.+)$/.exec(line);
    if (!field) continue;
    const key = field[1]!, value = field[2]!.trim();
    if (!fields.has(key)) fields.set(key, []);
    if (!fields.get(key)!.includes(value)) fields.get(key)!.push(value);
  }
  const get = (key: string) => fields.get(key) ?? [];
  const name = get('name')[0];
  const namespace = get('namespace')[0] ?? '', version = get('version')[0];
  if (namespace.length > 2048 || (version?.length ?? 0) > 160) throw Error('Invalid script identity');
  const matches = [...get('match'), ...get('include')];
  if (!name || name.length > 160 || !matches.length) throw Error('Supply @name and at least one @match');
  const runAt = get('run-at')[0] ?? 'document-end';
  if (runAt !== 'document-end' && runAt !== 'document-start' && runAt !== 'document-idle') throw Error('Unsupported script timing');
  const requested = get('grant');
  for (const grant of requested) if (!grants.has(grant)) throw Error('Unsupported script grant ' + grant);
  if (requested.includes('none') && requested.length > 1) throw Error('Conflicting grants');
  const resources: Resource[] = [];
  for (const value of get('require')) resources.push({ url: value });
  for (const value of get('resource')) {
    const parts = /^(\S+)\s+(\S+)$/.exec(value);
    if (!parts || resources.some(item => item.name === parts[1])) throw Error('Invalid or duplicate script resource');
    resources.push({ name: parts[1]!, url: parts[2]! });
  }
  if (resources.length > 24) throw Error('Too many script resources');
  for (const item of resources) {
    const url = scriptUrl(item.url);
    if (url.protocol !== 'https:' || item.url.includes('#')) throw Error('Script resources require a direct HTTPS address');
    item.url = url.href;
  }
  validateBody(code);
  return { id, code, enabled, name, namespace, version, matches, grants: requested, runAt, resources,
    include: matches.map(pattern), exclude: [...get('exclude'), ...get('exclude-match')].map(pattern),
    connectDomains: get('connect').map(domain) };
}
