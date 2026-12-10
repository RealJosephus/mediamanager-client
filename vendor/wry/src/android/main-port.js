// SPDX-License-Identifier: Apache-2.0 OR MIT
if (window === window.top && typeof window.ipc === 'undefined') {
  (() => {
    let port;
    const pending = [];
    window.addEventListener('message', event => {
      if (event.source !== null || event.data !== 'wry:main-ipc' || event.ports.length !== 1) return;
      if (port) port.close();
      port = event.ports[0];
      for (const body of pending.splice(0)) port.postMessage(body);
    });
    Object.defineProperty(window, 'ipc', { value: Object.freeze({
      postMessage(body) {
        if (typeof body !== 'string') throw new TypeError('Expected an IPC string');
        if (port) port.postMessage(body);
        else if (pending.length < 256) pending.push(body);
        else throw new Error('The main-frame IPC channel is unavailable');
      },
    }) });
  })();
}
