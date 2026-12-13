import type { ScriptServices } from '@mediamanager/host-core/web-scripts';
import type { WebPresentation } from '@mediamanager/host-core/web-engine';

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
    return action => {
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
      return !covered && saved.length ? pending ? 'waiting' : 'blocked' : 'ok';
    };
  })();`;
  let current: WebPresentation | undefined;
  async function send(tab: string, action: string) {
    return exchange(tab, 'typeof ' + name + '==="function"?' + name + '("' + action + '"):null').catch(() => undefined);
  }
  return {
    initialization,
    async present(next: WebPresentation, apply: () => Promise<void>) {
      const previous = current;
      if (previous?.tabId && previous.tabId !== next.tabId) void send(previous.tabId, 'forget');
      const same = previous?.tabId === next.tabId;
      if (next.tabId && next.occluded && same && !previous?.occluded) {
        // Queue the observation ahead of the native hide without waiting on a busy page.
        void send(next.tabId, 'cover');
      }
      await apply();
      current = next;
      if (next.tabId && !next.occluded && same && previous?.occluded) void send(next.tabId, 'reveal');
    },
    async blocked(tab: string, resume = false) {
      if (current?.tabId !== tab || current.occluded) return false;
      const response = await send(tab, resume ? 'continue' : 'status');
      return current?.tabId === tab && !current.occluded && response === 'blocked';
    },
  };
}
