export interface OutboundProxy {
  mode: 'system' | 'manual' | 'direct';
  url: string;
  bypass: string;
}

export const defaultOutboundProxy: Readonly<OutboundProxy> = Object.freeze({ mode: 'system', url: '', bypass: '' });

// Never echo a user-supplied URL in a validation error. Its userinfo can contain credentials.
function invalid(): never { throw Error('Invalid outbound proxy configuration'); }

function host(text: string) {
  if (!text || /[%\s\\/@?#]/u.test(text)) invalid();
  const address = text.includes(':') && !text.startsWith('[') ? '[' + text + ']' : text;
  let url: URL;
  try { url = new URL('http://' + address); } catch { invalid(); }
  if (url.port || !url.hostname) invalid();
  const name = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!name.startsWith('[') && (name.length > 253 ||
    name.split('.').some(part => !/^[a-z0-9_][a-z0-9_-]{0,62}$/.test(part) || part.endsWith('-')))) invalid();
  return name;
}

// URL parsing has already canonicalized IPv6 (including IPv4-mapped addresses).
function ipBytes(name: string): number[] | undefined {
  if (/^\d+(?:\.\d+){3}$/.test(name)) return name.split('.').map(Number);
  if (!name.startsWith('[')) return;
  const [a, b] = name.slice(1, -1).split('::');
  const first = a ? a.split(':') : [], last = b ? b.split(':') : [];
  return [...first, ...Array<string>(8 - first.length - last.length).fill('0'), ...last]
    .flatMap(pair => { const n = parseInt(pair, 16); return [n >>> 8, n & 255]; });
}

export function proxyBypassRules(input: string) {
  if (input.length > 4096) invalid();
  const entries = input.split(/[,\r\n]/).map(s => s.trim()).filter(Boolean);
  if (entries.length > 128) invalid();
  return entries.map(value => {
    if (value === '*') return { kind: 'any', name: '*', text: '*' } as const;
    const prefix = value.startsWith('*.') ? '*.' : value.startsWith('.') ? '.' : '';
    const raw = value.slice(prefix.length);
    const network = /^([^/]+)\/(\d{1,3})$/.exec(raw);
    if (network) {
      const name = host(network[1]!);
      const bytes = ipBytes(name), bits = Number(network[2]);
      if (prefix || !bytes || bits > bytes.length * 8) invalid();
      return { kind: 'network', name, bytes, bits, text: name.replace(/^\[|\]$/g, '') + '/' + bits } as const;
    }
    const parts = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(raw);
    const port = parts ? Number(parts[2]) : undefined;
    if (port !== undefined && (port < 1 || port > 65535)) invalid();
    const name = host(parts ? parts[1]! : raw);
    if (prefix && ipBytes(name)) invalid();
    return { kind: 'host', name, prefix, port, text: prefix + name + (port ? ':' + port : '') } as const;
  });
}

export function bypassOutboundProxy(hostname: string, port: number, bypass: string): boolean {
  const name = host(hostname);
  if (name === 'localhost' || name.endsWith('.localhost') || name === '[::1]' ||
      /^127(?:\.\d+){3}$/.test(name) || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(name)) return true;
  return proxyBypassRules(bypass).some(rule => {
    if (rule.kind === 'any') return true;
    if (rule.kind === 'network') {
      const address = ipBytes(name);
      return address?.length === rule.bytes.length && rule.bytes.every((part, i) =>
        !((part ^ address[i]!) & (255 << Math.max(0, Math.min(8, (i + 1) * 8 - rule.bits)))));
    }
    if (rule.port && rule.port !== port) return false;
    return (rule.prefix !== '*.' && name === rule.name) || (!!rule.prefix && name.endsWith('.' + rule.name));
  });
}

export function normalizeOutboundProxy(value: unknown): OutboundProxy {
  if (!value || typeof value !== 'object') invalid();
  const { mode, url, bypass } = value as Partial<OutboundProxy>;
  if (mode === 'system' || mode === 'direct') return { mode, url: '', bypass: '' };
  if (mode !== 'manual' || typeof url !== 'string' || typeof bypass !== 'string' || url.length > 2048) invalid();
  const raw = url.trim();
  if (!/^https?:\/\/[^/?#\\\s]+\/?$/i.test(raw) || /[\u0000-\u001f\u007f]|:\/?$/.test(raw)) invalid();
  let endpoint: URL;
  try {
    endpoint = new URL(raw);
    const username = decodeURIComponent(endpoint.username), password = decodeURIComponent(endpoint.password);
    if (/[:\u0000-\u001f\u007f]/.test(username) || /[\u0000-\u001f\u007f]/.test(password)
        || (raw.includes('@') && !username) || raw.split('@').length > 2) invalid();
  } catch { invalid(); }
  if (!endpoint.hostname || endpoint.port === '0' || endpoint.pathname !== '/') invalid();
  host(endpoint.hostname);
  return { mode, url: endpoint.href.slice(0, -1),
    bypass: [...new Set(proxyBypassRules(bypass).map(rule => rule.text))].join(',') };
}

/** Reuse a saved secret only for the exact scheme, hostname and effective port
 * it was saved for. Accept pasted userinfo or the separate fields, never both. */
export function withProxyCredentials(draft: OutboundProxy,
  { username, password, forget }: { username: string; password: string; forget: boolean }, stored?: URL): OutboundProxy {
  const next = normalizeOutboundProxy(draft);
  if (next.mode !== 'manual') return next;
  const url = new URL(next.url);
  if (url.username) {
    if (username || password || forget) invalid();
    return next;
  }
  if (forget) return next;
  if (username) {
    if (username.includes(':')) invalid();
    url.username = encodeURIComponent(username);
    url.password = encodeURIComponent(password);
  } else if (password) invalid();
  else if (stored?.username && stored.origin === url.origin) {
    url.username = stored.username;
    url.password = stored.password;
  }
  return normalizeOutboundProxy({ ...next, url: url.href });
}
