import type { WebAuthProbe, WebContentMode, WebViewportMatchRule } from '@mediamanager/plugin-sdk';
import { matchesPage, pattern, validateBody } from './userscript-metadata.ts';
import { playerMessages } from '../osd/player-labels.mjs';

export interface ViewportPolicy {
  hosts: string[];
  playback?: { binding: string; mediaHosts(page: URL): readonly string[] };
  authProbe?: WebAuthProbe;
  initialization: string;
  program?(mode: WebContentMode): string;
  accepts(address: string): boolean;
}

/** Compiled only for the owning workspace. Top-level navigation is restricted
 * to the HTTPS sites, while each asset has its own narrower path rules. */
export async function compileViewportPolicy(rules: readonly WebViewportMatchRule[], read: (path: string) => Promise<string>,
  authProbe?: WebAuthProbe, locale = 'en-US', playerSource?: string, nativeVideo = false): Promise<ViewportPolicy> {
  const language = JSON.stringify(new Intl.Locale(locale).baseName);
  const mediaRules = rules.filter(rule => rule.playerAdapter && rule.mediaHosts?.length);
  const binding = nativeVideo && mediaRules.length ? '_media' + crypto.randomUUID().replaceAll('-', '') : undefined;
  const hosts = new Set<string>();
  const programs: { code: string; modes: WebViewportMatchRule['contentModes']; player: boolean }[] = [];
  for (const rule of rules) {
    const matches = rule.matches.map(pattern);
    for (const match of matches) {
      if (match.scheme !== 'https' || match.host === '*' || match.host.endsWith('.localhost')) throw Error('Expected a site hostname');
      hosts.add(match.host);
    }
    if (rule.playerAdapter !== undefined && (!playerSource || !rule.jsAssets?.includes(rule.playerAdapter))) {
      throw Error('A site adapter requires the core player and a declared script');
    }
    const styles = await Promise.all((rule.cssAssets ?? []).map(read));
    const scripts = await Promise.all((rule.jsAssets ?? []).map(read));
    if (!styles.length && !scripts.length) continue;
    for (const code of scripts) validateBody(code);
    const css = styles.length ? [
      'const node = document.createElement("style");',
      'node.textContent = ' + JSON.stringify(styles.join('\n')) + ';',
      'function add() { (document.head || document.documentElement).appendChild(node); }',
      'if (document.documentElement) add(); else {',
      ' const observer = new MutationObserver(() => { if (document.documentElement) { observer.disconnect(); add(); } });',
      ' observer.observe(document, { childList: true });',
      '}',
    ].join('\n') : '';
    const action = 'function(){\n' + css + '\n' + scripts.map((code, index) => {
      const adapter = !!rule.playerAdapter && rule.jsAssets?.[index] === rule.playerAdapter;
      return '(function(pluginLocale,pluginPlayer){\n' + code + '\n}).call(window,' + language +
        (adapter ? ',getPlayer()' : '') + ');';
    }).join('\n') + '\n}';
    programs.push({ modes: rule.contentModes, player: !!rule.playerAdapter,
      code: 'if (' + JSON.stringify(matches) + '.some(rule => matches(rule, address))) {'
      + (rule.runAt === 'document-end' ? 'document.addEventListener("DOMContentLoaded", ' + action + ', {once:true});'
        : '(' + action + ')();') + '}' });
  }
  if (!hosts.size) throw Error('Empty site policy');
  const compile = (mode: Exclude<WebContentMode, 'auto'>) => {
    const active = programs.filter(item => !item.modes || item.modes.includes(mode));
    const player = active.some(item => item.player)
      ? 'let player; function getPlayer(){if (player) return player; player = ' + playerSource +
        '(' + language + ',' + JSON.stringify(playerMessages(locale)) + ',' + !!binding + ');' +
        (binding ? 'Object.defineProperty(window, "' + binding + '", {value: input => player.exchangePlayback(input)});' : '') +
        'return player;}\n' : '';
    return '(function(matches){\n'
      + 'if (window !== window.top || location.protocol !== "https:" || location.port) return;\n'
      + player + 'const address = new URL(location.href);\n' + active.map(item => item.code).join('\n')
      + '\n})(' + matchesPage.toString() + ');';
  };
  const initialization = compile('desktop');
  const mobile = compile('mobile');
  const hybrid = compile('hybrid-watch');
  for (const body of new Set([initialization, mobile, hybrid])) validateBody(body);
  const policy: ViewportPolicy = {
    hosts: [...hosts],
    playback: binding ? { binding, mediaHosts(page) {
      if (page.protocol !== 'https:' || page.port || page.username || page.password) return [];
      return mediaRules.find(rule => rule.matches.some(value => matchesPage(pattern(value), page)))?.mediaHosts ?? [];
    } } : undefined,
    initialization,
    program: mode => mode === 'mobile' ? mobile : mode === 'hybrid-watch' ? hybrid : initialization,
    accepts(address) {
      const url = new URL(address);
      if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
      for (const host of hosts) if (matchesPage({ host, scheme: 'https', path: '/*' }, url)) return true;
      return false;
    },
  };
  if (authProbe) {
    const { origin, cookieNames } = authProbe;
    if (!policy.accepts(origin) || new URL(origin).origin !== origin || origin.includes('*')
      || !cookieNames.length || cookieNames.length > 8 || new Set(cookieNames).size !== cookieNames.length
      || cookieNames.some(name => !/^[a-zA-Z0-9_-]{1,128}$/.test(name))) throw Error('Invalid site authentication policy');
    policy.authProbe = { origin, cookieNames: [...cookieNames] };
  }
  return policy;
}
