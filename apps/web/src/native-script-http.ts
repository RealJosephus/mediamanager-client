import { invoke } from '@tauri-apps/api/core';
import type { ScriptRequest, ScriptResponse } from '@mediamanager/host-core/web-scripts';

/** Read on demand. A revoked document can close the native request while
 * the server is still preparing headers or between two SSE events. */
export async function* scriptHttp(request: ScriptRequest, signal: AbortSignal): AsyncGenerator<ScriptResponse> {
  const id = crypto.randomUUID().replaceAll('-', '');
  signal.throwIfAborted();
  await invoke('web_script_http', { id, operation: 'open', request });
  let closing: Promise<unknown> | undefined;
  const close = () => { closing ??= invoke('web_script_http', { id, operation: 'close' }).catch(() => {}); };
  signal.addEventListener('abort', close, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const result = await invoke<ScriptResponse | { done: true }>('web_script_http', { id, operation: 'read' });
      signal.throwIfAborted();
      if ('done' in result) return;
      yield result;
    }
  } finally {
    signal.removeEventListener('abort', close);
    close();
    await closing;
  }
}
