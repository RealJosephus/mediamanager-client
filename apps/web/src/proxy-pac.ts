import { normalizeOutboundProxy, proxyBypassRules, type OutboundProxy } from '@mediamanager/app-state/outbound-proxy';

/** PAC files have no credential channel. Browser authentication is kept
 * separate, and the script never resolves remote names on the local network. */
export function proxyPac(settings: OutboundProxy) {
  const { mode, url, bypass } = normalizeOutboundProxy(settings);
  if (mode === 'system') throw Error('Remove the custom configuration to restore system routing');
  if (mode === 'direct') return 'function FindProxyForURL(url, host) { return "DIRECT"; }\n';
  const proxy = new URL(url);
  if (proxy.username || proxy.password) throw Error('Proxy credentials are not allowed in PAC files');
  const secure = proxy.protocol === 'https:';
  const destination = (secure ? 'HTTPS ' : 'PROXY ') + proxy.hostname + ':' + (proxy.port || (secure ? '443' : '80'));
  const rules = proxyBypassRules(bypass);
  // PAC interpreters also run on systems with older JS engines.
  return `function FindProxyForURL(url, host) {
  var rules = ${JSON.stringify(rules)};
  var scheme = url.slice(0, url.indexOf(":")).toLowerCase();
  if (!/^(http|https|ws|wss)$/.test(scheme)) return "DIRECT";
  var match = /^[^:]+:\\/\\/(?:[^@\\/]+@)?(?:\\[[^\\]]+\\]|[^\\/:]+):(\\d+)/.exec(url);
  var port = match ? Number(match[1]) : (scheme === "https" || scheme === "wss" ? 443 : 80);
  var name = host.toLowerCase().replace(/\\.$/, "");
  if (name.indexOf(":") !== -1 && name.charAt(0) !== "[") name = "[" + name + "]";
  if (name === "localhost" || /\\.localhost$/.test(name) || /^127(?:\\.\\d+){3}$/.test(name)) return "DIRECT";

  function bytes(ip) {
    var a, b, j, n, result = [];
    if (/^\\d+(?:\\.\\d+){3}$/.test(ip)) return ip.split(".");
    if (ip.charAt(0) !== "[") return result;
    var parts = ip.slice(1,-1).split("::");
    a = parts[0] ? parts[0].split(":") : [];
    b = parts[1] ? parts[1].split(":") : [];
    while (a.length + b.length < 8) a.push("0");
    a = a.concat(b);
    for (j = 0; j < a.length; j++) {
      n = parseInt(a[j],16);
      result.push(n >>> 8, n & 255);
    }
    return result;
  }

  var address = bytes(name), i, rule, j, bits;
  if (address.length === 16 && address.slice(0,10).join() === "0,0,0,0,0,0,0,0,0,0" &&
      (address.slice(10).join() === "0,0,0,0,0,1" || address.slice(10,13).join() === "255,255,127")) return "DIRECT";
  for (i = 0; i < rules.length; i++) {
    rule = rules[i];
    if (rule.kind === "any") return "DIRECT";
    if (rule.kind === "network") {
      if (address.length !== rule.bytes.length) continue;
      for (j = 0; j < address.length; j++) {
        bits = Math.max(0, Math.min(8, rule.bits - j * 8));
        if ((address[j] ^ rule.bytes[j]) & (255 << (8 - bits))) break;
      }
      if (j === address.length) return "DIRECT";
    } else if (!rule.port || rule.port === port) {
      if (rule.prefix !== "*." && name === rule.name) return "DIRECT";
      if (rule.prefix && name.slice(-rule.name.length - 1) === "." + rule.name) return "DIRECT";
    }
  }
  return ${JSON.stringify(destination)};
}
`;
}
