import type { ScriptServices } from '@mediamanager/host-core/web-scripts';
import type { WebPresentation } from '@mediamanager/host-core/web-engine';

export interface PagePresentation {
  tabId: string;
  document?: string;
  fullscreen: boolean;
  theater: boolean;
  controls: boolean;
  orientation?: 'portrait' | 'landscape';
  blocked: boolean;
}

// Executed only in the unprivileged page. Element identity, the document and media URLs never leave the renderer.
export function viewportMedia(exchange: ScriptServices['exchange']) {
  const name = '_visual' + crypto.randomUUID().replaceAll('-', '');
  const initialization = `const ${name} = (() => {
    let saved = [], covered = false, generation = 0, pending = 0, url = '';
    const same = entry => url === location.href && entry.node.isConnected && !entry.node.ended &&
      entry.node.currentSrc === entry.src && entry.node.srcObject === entry.object;
    const valid = () => saved.filter(entry => same(entry) && entry.node.paused);
    function forget() { saved = []; covered = false; generation++; pending = 0; }
    addEventListener('pagehide', forget);
    const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
    const full = () => document.fullscreenElement || document.webkitFullscreenElement;
    const exclusive = () => Array.from(document.querySelectorAll('video')).find(node => node.webkitDisplayingFullscreen);
    const marked = name => document.documentElement?.hasAttribute('data-mm-' + name) === true;
    const controls = () => marked('locked') || marked('control-drawer');
    function presentation(blocked, nativeFullscreen) {
      const element = full() || exclusive();
      // Android can move the playing video into a custom view before the DOM
      // reports a fullscreen element. Never use the phone viewport as a video size.
      const root = element || (nativeFullscreen ? document : null);
      const video = element?.matches('video') ? element : Array.from(root?.querySelectorAll('video') || [])
        .filter(node => node.videoWidth && node.videoHeight && !node.ended)
        .sort((a, b) => Number(a.paused) - Number(b.paused) || b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
      const width = video?.videoWidth;
      const height = video?.videoHeight;
      return JSON.stringify({ document: token, blocked, fullscreen: !!element, controls: controls(), theater: marked('theater-page'),
        orientation: width && height && width !== height ? width > height ? 'landscape' : 'portrait' : undefined });
    }
    return (action, documentId, nativeFullscreen) => {
      if (action === 'back') {
        if (documentId !== token) return 'stale';
        if (controls()) dispatchEvent(new Event('mm-control-back'));
        else if (full()) {
          const exit = document.exitFullscreen || document.webkitExitFullscreen;
          if (!exit) return 'native';
          Promise.resolve(exit.call(document)).catch(() => {});
        } else if (exclusive()) exclusive().webkitExitFullscreen();
        else if (marked('theater-page')) dispatchEvent(new Event('mm-exit-theater'));
        else return 'native';
        return 'handled';
      }
      if (action === 'cover' && !covered) {
        forget();
        covered = true;
        url = location.href;
        saved = Array.from(document.querySelectorAll('video,audio'))
          .filter(node => !node.paused && !node.ended)
          .map(node => ({ node, src: node.currentSrc, object: node.srcObject }));
      }
      if (action === 'forget') forget();
      if ((action === 'reveal' && covered) || action === 'continue') {
        covered = false;
        const id = ++generation;
        saved = valid();
        pending = saved.length;
        for (const entry of saved) {
          const done = () => { if (id === generation) pending--; };
          try { Promise.resolve(entry.node.play()).then(done, done); } catch { done(); }
        }
      }
      if (!covered && !pending) saved = valid();
      return presentation(!covered && !pending && !!saved.length, nativeFullscreen);
    };
  })();`;
  let current: WebPresentation | undefined;
  const native = new Map<string, boolean>();
  let revision = 0;
  async function send(tab: string, action: string, doc?: string) {
    const request = exchange(tab, 'typeof ' + name + '==="function"?' + name + '(' + JSON.stringify(action) + ',' +
      JSON.stringify(doc ?? '') + ',' + (native.get(tab) === true) + '):null')
      .catch(() => undefined);
    if (action !== 'status' && action !== 'back') return request;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([request, new Promise<undefined>(resolve => { timer = setTimeout(resolve, 250); })]);
    } finally { clearTimeout(timer); }
  }
  return {
    initialization,
    async transfer(tab: string) {
      if (current?.tabId !== tab) throw Error('Tab changed');
      // Play and pause now belong to the headset. Revealing the flat tab
      // must not resume a video the viewer paused while immersed.
      await send(tab, 'forget');
    },
    native(tab: string, active?: boolean) {
      if (current?.tabId !== tab) return;
      if (typeof active === 'boolean') native.set(tab, active);
      else native.delete(tab);
    },
    async back(state: PagePresentation) {
      if (current?.tabId !== state.tabId || current.occluded) return;
      revision++;
      if (!state.document) return 'native';
      const response = await send(state.tabId, 'back', state.document);
      if (current?.tabId !== state.tabId || current.occluded || response === 'stale') return;
      return response === 'handled' ? 'handled' : 'native';
    },
    async present(next: WebPresentation, apply: () => Promise<void>) {
      const previous = current;
      if (previous?.tabId && previous.tabId !== next.tabId) {
        revision++;
        native.delete(previous.tabId);
        void send(previous.tabId, 'forget');
      }
      const same = previous?.tabId === next.tabId;
      if (next.tabId && next.occluded && same && !previous?.occluded) {
        // Queue the observation ahead of the native hide without waiting on a busy page.
        void send(next.tabId, 'cover');
      }
      await apply();
      current = next;
      if (next.tabId && !next.occluded && same && previous?.occluded) void send(next.tabId, 'reveal');
    },
    async inspect(tab: string, resume = false): Promise<PagePresentation | undefined> {
      if (current?.tabId !== tab || current.occluded) return;
      const id = ++revision;
      const response = await send(tab, resume ? 'continue' : 'status');
      if (revision !== id || current?.tabId !== tab || current.occluded) return;
      const state: PagePresentation = { tabId: tab, fullscreen: native.get(tab) === true,
        controls: false, theater: false, blocked: false };
      if (typeof response !== 'string' || response.length > 1024) return state;
      try {
        const value = JSON.parse(response);
        if (!value || typeof value.document !== 'string' || !/^\d+(-\d+){3}$/.test(value.document)) return state;
        state.document = value.document;
        state.controls = value.controls === true;
        state.theater = value.theater === true;
        state.blocked = value.blocked === true;
        if (!native.has(tab)) state.fullscreen = value.fullscreen === true;
        if (state.fullscreen && (value.orientation === 'portrait' || value.orientation === 'landscape')) state.orientation = value.orientation;
      } catch { /* A closed or replaced document has no active controls. */ }
      return state;
    },
  };
}
