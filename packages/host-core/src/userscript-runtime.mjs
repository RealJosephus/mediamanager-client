// Serialized as source for a native document-start script. Keep the entire
// implementation self-contained. No property, IPC handler or privileged
// function is installed on window, including on pages with a strict CSP.
export function documentRuntime(definitions, programs, exceptions, matchesPage) {
  if (window !== window.top || !/^https?:$/.test(location.protocol) || exceptions.includes(location.hostname)) return;
  const page = new URL(location.href);
  const address = page.href, apply = Reflect.apply;
  const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-');
  const create = Object.create, keys = Object.keys, entries = Object.entries, freeze = Object.freeze;
  const parse = JSON.parse, stringify = JSON.stringify, assign = Object.assign;
  const from = Array.from, decode = atob.bind(window);
  const bytesOf = text => {
    const binary = decode(text), bytes = new Uint8Array(binary.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  const callbacks = create(null), changes = create(null), menus = create(null);
  const outgoing = create(null);
  let head = 0, tail = 0, sequence = 0, size = 0;
  const send = (id, action, data, onMessage) => {
    const request = ++sequence;
    const frame = stringify(assign(create(null), { id, action, request, data }));
    if (frame.length > 2300000 || size + frame.length > 4194304 || tail - head >= 256) throw Error('Script queue full');
    if (onMessage) callbacks[request] = onMessage;
    outgoing[tail++] = frame;
    size += frame.length;
    return request;
  };
  const logger = console.error.bind(console);
  const invoke = (fn, value) => {
    if (typeof fn === 'function') {
      try { fn(value); } catch (reason) { logger(reason); }
    }
  };
  function xhr(id, details, modern) {
    if (!details || typeof details.url !== 'string') throw TypeError('Expected a request address');
    const type = details.responseType || 'text';
    if (!['text', 'json', 'arraybuffer', 'blob', 'stream'].includes(type)) throw TypeError('Unsupported response type');
    if (details.data != null && typeof details.data !== 'string') throw TypeError('Expected a text request body');
    const data = { url: details.url, method: details.method || 'GET', timeout: details.timeout || 0,
      headers: entries(details.headers || {}), body: details.data };
    const decoder = new TextDecoder(), binary = [];
    let loaded = 0, total = 0, timer, sink, resolve, reject, request, completed = false;
    const result = modern ? new Promise((ok, fail) => { resolve = ok; reject = fail; }) : {};
    const state = { readyState: 1, status: 0, statusText: '', responseText: '', responseHeaders: '',
      response: null, finalUrl: details.url, context: details.context };
    function notify(key) {
      invoke(details[key], { ...state, loaded, total, lengthComputable: total > 0 });
    }
    function finish(kind, error) {
      if (completed) return;
      completed = true;
      delete callbacks[request];
      clearTimeout(timer);
      state.readyState = 4;
      if (error) {
        state.error = error;
        sink?.error(Error(error));
        reject?.(Error(error));
      } else {
        sink?.close();
        resolve?.(state);
      }
      notify('onreadystatechange');
      notify(kind);
      notify('onloadend');
    }
    function abort(timeout) {
      if (completed) return;
      try { send(id, 'abort', request); }
      finally { finish(timeout ? 'ontimeout' : 'onabort', timeout ? 'Request timed out' : 'Request aborted'); }
    }
    result.abort = () => abort(false);
    function receive(message) {
      if (completed) return;
      if (message.error) return finish('onerror', message.error);
      if (message.status) {
        state.status = message.status;
        state.statusText = message.statusText;
        state.responseHeaders = message.headers.map(([key, value]) => key + ': ' + value).join('\r\n');
        state.finalUrl = message.url;
        total = Number(message.headers.find(([name]) => name === 'content-length')?.[1]) || 0;
        state.readyState = 2;
        if (type === 'stream') {
          state.response = new ReadableStream({
            start(controller) { sink = controller; },
            cancel() { sink = null; abort(false); },
          });
        }
        notify('onreadystatechange');
        notify('onloadstart');
      } else if (message.data) {
        const bytes = bytesOf(message.data);
        loaded += bytes.length;
        if (sink) sink.enqueue(bytes);
        else if (type === 'blob' || type === 'arraybuffer') binary.push(bytes);
        else {
          state.responseText += decoder.decode(bytes, { stream: true });
          if (type === 'text') state.response = state.responseText;
        }
        state.readyState = 3;
        notify('onreadystatechange');
        notify('onprogress');
      } else if (message.done) {
        if (type === 'arraybuffer') {
          const value = new Uint8Array(loaded);
          let offset = 0;
          for (const chunk of binary) { value.set(chunk, offset); offset += chunk.length; }
          state.response = value.buffer;
        } else if (type === 'blob') state.response = new Blob(binary, {
          type: state.responseHeaders.match(/^content-type:\s*(.+)$/im)?.[1] || '',
        });
        else if (type !== 'stream') {
          state.responseText += decoder.decode();
          if (type === 'text') state.response = state.responseText;
          else { try { state.response = parse(state.responseText); } catch { state.response = null; } }
        }
        finish('onload');
      }
    }
    request = send(id, 'fetch', data, receive);
    if (data.timeout > 0) timer = setTimeout(() => abort(true), data.timeout);
    return result;
  }

  function prepare(definition, run) {
    const { id, grants, runAt, resources, name, namespace, version } = definition;
    if (!definition.include.some(pattern => matchesPage(pattern, page))
      || definition.exclude.some(pattern => matchesPage(pattern, page))) return;
    const store = assign(create(null), definition.values);
    const listeners = create(null), commands = menus[id] = create(null);
    let listenerId = 0;
    function registerMenuCommand(caption, callback, options) {
      const label = String(caption).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
      const key = String(options?.id ?? label);
      if (!key || key.length > 160 || !label || label.length > 160 || typeof callback !== 'function') {
        throw Error('Invalid menu command');
      }
      commands[key] = { callback, generation: send(id, 'menu', { key, label }) };
      return key;
    }
    function unregisterMenuCommand(key) {
      key = String(key);
      if (!commands[key]) return;
      send(id, 'menu', { key, label: null });
      delete commands[key];
    }
    function addValueChangeListener(key, callback) {
      if (typeof key !== 'string' || !key || typeof callback !== 'function') throw Error('Invalid value listener');
      listeners[++listenerId] = { key, callback };
      return listenerId;
    }
    const removeValueChangeListener = token => { delete listeners[token]; };
    const read = (key, fallback) => typeof store[key] === 'string' ? parse(store[key]) : fallback;
    changes[id] = (data, remote = false) => {
      const before = store[data.key] ?? null;
      if (before === data.value) return;
      if (data.value == null) delete store[data.key];
      else store[data.key] = data.value;
      for (const token of keys(listeners)) {
        const entry = listeners[token];
        if (entry?.key === data.key) invoke(() => entry.callback(data.key,
          before === null ? undefined : parse(before), data.value === null ? undefined : parse(data.value), remote));
      }
    };
    const resource = key => {
      const file = resources.find(item => item.name === key);
      if (!file) throw Error('Unknown script resource');
      return file;
    };
    const info = freeze({ script: freeze({ name, namespace, version, runAt, grants }), scriptHandler: 'MediaManager' });
    const log = console.log.bind(console);
    const write = (key, value, async) => {
      if (typeof key !== 'string' || !key || key.length > 256 || value === undefined) throw Error('Invalid script value');
      const data = { key, value };
      if (async) return new Promise((ok, fail) => send(id, 'write', data, result => {
        if (result.error) fail(Error(result.error));
        else { changes[id](data); ok(); }
      }));
      send(id, 'write', data);
      changes[id](data);
    };
    function addStyle(text) {
      const node = document.createElement('style');
      node.textContent = text;
      const add = () => (document.head || document.documentElement).appendChild(node);
      if (document.documentElement) add();
      else document.addEventListener('DOMContentLoaded', add, { once: true });
      return node;
    }
    const text = key => new TextDecoder().decode(bytesOf(resource(key).data));
    const url = key => 'data:' + resource(key).type + ';base64,' + resource(key).data;
    const api = {
      GM_info: info, unsafeWindow: window, GM_addStyle: addStyle, GM_getResourceText: text,
      GM_getResourceURL: url, GM_getResourceUrl: url, GM_listValues: () => keys(store), GM_getValue: read,
      GM_setValue: (key, value) => write(key, stringify(value), false), GM_deleteValue: key => write(key, null, false),
      GM_xmlhttpRequest: details => xhr(id, details, false),
      GM_registerMenuCommand: registerMenuCommand, GM_unregisterMenuCommand: unregisterMenuCommand, GM_log: log,
      GM_addValueChangeListener: addValueChangeListener, GM_removeValueChangeListener: removeValueChangeListener,
    };
    const modern = {
      info, addStyle: async value => addStyle(value), getResourceText: async key => text(key),
      getResourceUrl: async key => url(key), getResourceURL: async key => url(key),
      listValues: async () => keys(store), getValue: async (key, fallback) => read(key, fallback),
      setValue: (key, value) => write(key, stringify(value), true), deleteValue: key => write(key, null, true),
      xmlHttpRequest: details => xhr(id, details, true),
      registerMenuCommand: async (...args) => registerMenuCommand(...args),
      unregisterMenuCommand: async key => unregisterMenuCommand(key), log,
      addValueChangeListener: async (...args) => addValueChangeListener(...args),
      removeValueChangeListener: async token => removeValueChangeListener(token),
    };
    const GM = create(null);
    const params = grants.filter(grant => grant !== 'none' && !grant.startsWith('GM.')).map(grant => api[grant]);
    for (const grant of grants) if (grant.startsWith('GM.')) GM[grant.slice(3)] = modern[grant.slice(3)];
    const args = [freeze(GM), ...params];
    const launch = () => {
      try { apply(run, window, args); }
      catch (reason) { logger('User script failed', name, reason); }
    };
    if (runAt === 'document-start') return launch;
    if (runAt === 'document-end') document.addEventListener('DOMContentLoaded', launch, { once: true });
    else window.addEventListener('load', launch, { once: true });
  }
  const starts = definitions.map((definition, index) => prepare(definition, programs[index]));
  for (const start of starts) if (start) start();

  // A random lexical binding in the top frame is the only rendezvous. The
  // native caller supplies replies tagged with this document's fresh nonce.
  return (forDocument, replies) => {
    if (forDocument === nonce) {
      for (let i = 0; i < replies.length; i++) {
        const message = replies[i];
        if (message.menu) {
          const entry = menus[message.id]?.[message.menu];
          if (entry && entry.generation === message.generation) invoke(entry.callback, { type: 'click' });
        } else if (message.change) invoke(() => changes[message.id]?.(message.change, true));
        else {
          invoke(callbacks[message.request], message);
          if (message.done || message.error) delete callbacks[message.request];
        }
      }
    }
    const frame = assign(create(null), { nonce, url: address });
    // A native engine may defer the first evaluation until commit and
    // discard its callback. A probe must never consume the first request.
    if (forDocument === nonce && head < tail) {
      frame.message = outgoing[head];
      size -= frame.message.length;
      delete outgoing[head++];
    }
    return stringify(frame);
  };
}
