import type { WebEngineTransport } from '@mediamanager/host-core/web-engine';
import type { ScriptServices } from '@mediamanager/host-core/web-scripts';

type Battery = { charging: boolean; level: number };

// The document returns only an eligibility bit. Input values never leave it.
export function browserPerformance(exchange: ScriptServices['exchange'], hardware = false): NonNullable<WebEngineTransport['performance']> {
  const name = '_lifecycle' + crypto.randomUUID().replaceAll('-', '');
  const source = `const ${name} = (() => {
    if (window !== window.top) return;
    let dirty = false, media = false, rules, mode = 'off';
    const protect = e => { if (e.isTrusted) dirty = true; };
    for (const event of ['beforeinput','input','change','paste','drop']) addEventListener(event, protect, true);
    addEventListener('play', e => { if (e.target instanceof HTMLMediaElement) media = true; }, true);
    const apply = () => {
      if (mode === 'off' || document.hidden) { rules?.remove(); rules = undefined; return; }
      if (rules?.isConnected || !document.head || !HTMLScriptElement.supports?.('speculationrules')) return;
      try {
        rules = document.createElement('script');
        rules.type = 'speculationrules';
        rules.textContent = JSON.stringify({prefetch:[{source:'document', eagerness: mode,
          where: {and:[{href_matches: location.origin + '/*'},
            {not: {selector_matches: 'a[download], a[rel~="nofollow"], a[referrerpolicy], a[target="_blank"]'}}]}}]});
        document.head.append(rules);
      } catch { rules = undefined; }
    };
    document.addEventListener('visibilitychange', apply);
    return (command, url) => {
      if (command === 'idle') {
        if (document.readyState !== 'complete' || location.href !== url || dirty || media ||
            document.pictureInPictureElement || document.fullscreenElement ||
            document.querySelector('iframe, frame, object, embed, [contenteditable], [role="textbox"], [role="application"]') ||
            [...document.querySelectorAll('input, textarea')].some(item => item.value !== item.defaultValue ||
              (item instanceof HTMLInputElement && item.checked !== item.defaultChecked)) ||
            [...document.querySelectorAll('audio,video')].some(item => !item.paused || item.srcObject || item.mediaKeys)) return 'busy';
        return 'idle';
      }
      if (mode !== command) { rules?.remove(); rules = undefined; mode = command; }
      apply();
      return 'ok';
    };
  })();`;
  const supports = typeof HTMLScriptElement.supports === 'function' && HTMLScriptElement.supports('speculationrules');
  const device = navigator as Navigator & { getBattery?(): Promise<Battery> };
  let power: Battery | undefined;
  void device.getBattery?.().then(battery => { power = battery; }).catch(() => {});
  async function send(id: string, command: string, url = '') {
    const script = 'typeof ' + name + '==="function"?' + name + '(' + JSON.stringify(command) + ',' + JSON.stringify(url) + '):null';
    return exchange(id, script).catch(() => undefined);
  }
  return {
    initialization: source,
    async status({ energy, preload, activeTab }) {
      const saving = !!power && !power.charging && (energy === 'unplugged' || energy === 'low' && power.level <= 0.2);
      if (activeTab && supports) {
        const mode = saving || preload === 'off' ? 'off' : preload === 'extended' ? 'moderate' : 'conservative';
        void send(activeTab, mode);
      }
      return { battery: !!power, preload: supports, saving, hardware };
    },
    async idle(id, url) {
      // A stalled page must never obstruct navigation or cause a discard.
      let timer: number | undefined;
      try {
        const result = await Promise.race([send(id, 'idle', url),
          new Promise<undefined>(resolve => { timer = window.setTimeout(() => resolve(undefined), 250); })]);
        return result === 'idle';
      } finally { clearTimeout(timer); }
    },
  };
}
