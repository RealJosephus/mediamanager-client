import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

const [port, mode] = process.argv.slice(2);
const deadline = Date.now() + 7000;
const trace = `(() => {
  const stop = document.querySelector('.controls button[aria-keyshortcuts="MediaStop"]');
  if (!stop) return null;
  const events = window.mmControlEvents = [];
  for (const type of ['focusin', 'pointerdown', 'pointerup', 'click']) {
    document.addEventListener(type, event => {
      const element = event.target.closest?.('button, input') ?? event.target;
      events.push({ type, trusted: event.isTrusted, label: element.getAttribute?.('aria-label'),
        tag: element.tagName, x: event.clientX, y: event.clientY });
    }, true);
  }
  const { x, y, width, height } = stop.getBoundingClientRect();
  const hit = document.elementFromPoint(x + width / 2, y + height / 2)?.closest('button');
  return { stop: { x, y, width, height }, hit: hit?.getAttribute('aria-label'),
    dpr: devicePixelRatio, focused: document.hasFocus(), visibility: document.visibilityState };
})()`;
const read = '({ events: window.mmControlEvents, title: document.querySelector("h1")?.textContent })';

while (Date.now() < deadline) {
  let socket;
  try {
    const tabs = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1500) }).then(r => r.json());
    const page = tabs.find(tab => tab.type === 'page' && tab.url.includes('?native'));
    if (page) {
      socket = new WebSocket(page.webSocketDebuggerUrl);
      await once(socket, 'open', { signal: AbortSignal.timeout(1500) });
      const reply = once(socket, 'message', { signal: AbortSignal.timeout(1500) });
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
        expression: mode === 'arm' ? trace : read, returnByValue: true,
      } }));
      const [event] = await reply;
      const value = JSON.parse(event.data).result?.result?.value;
      if (value) { console.log(JSON.stringify(value)); break; }
    }
  } catch (error) {
    if (Date.now() >= deadline) console.error(error.message);
  } finally { socket?.close(); }
  await sleep(150);
}
