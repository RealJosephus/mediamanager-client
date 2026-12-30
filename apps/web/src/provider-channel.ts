import type { DownloadDescription } from '@mediamanager/host-core/source-runtime';

export interface ProviderRequest {
  providerPort: MessagePort;
  lifetimePort: MessagePort;
  program: string;
  canExtract?: boolean;
}

export interface ProviderStart {
  port: MessagePort;
  program: string;
  canExtract?: boolean;
}

type Message = { id: number; method: string; args: unknown[] } | {
  reply: number; value?: unknown; error?: string; workspaceMessage?: boolean;
};

// Each direction has its own request IDs. Calls may issue service requests while
// awaiting a response, including aborts during a download or a device sign-in.
export function providerChannel(port: MessagePort, handle: (method: string, args: unknown[]) => Promise<unknown>,
  failed: () => void) {
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let serial = 0, closed = false;
  function send(message: Message) {
    if (closed) return;
    if ('reply' in message && message.value instanceof Uint8Array && message.value.buffer instanceof ArrayBuffer) {
      const bytes = message.value.slice();
      port.postMessage({ reply: message.reply, value: bytes }, [bytes.buffer]);
    } else port.postMessage(message);
  }
  port.onmessageerror = failed;
  port.onmessage = ({ data }: MessageEvent<Message>) => {
    if (closed) return;
    if ('reply' in data) {
      const callback = pending.get(data.reply);
      pending.delete(data.reply);
      if (data.error !== undefined) {
        const error = Error(data.error);
        if (data.workspaceMessage === true) error.name = 'WorkspaceMessage';
        callback?.reject(error);
      } else callback?.resolve(data.value);
    } else {
      void handle(data.method, data.args).then(value => send({ reply: data.id, value })).catch(error =>
        send({ reply: data.id, error: error instanceof Error ? error.message : 'response',
          workspaceMessage: error instanceof Error && error.name === 'WorkspaceMessage' }));
    }
  };
  return {
    call<T>(method: string, ...args: unknown[]): Promise<T> {
      if (closed) return Promise.reject(Error('closed'));
      const id = ++serial;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: value => resolve(value as T), reject });
        try { send({ id, method, args }); }
        catch (error) { pending.delete(id); reject(error); }
      });
    },
    close() {
      closed = true;
      for (const waiter of pending.values()) waiter.reject(Error('closed'));
      pending.clear();
      port.close();
    },
  };
}

export interface ProviderHttpResponse extends DownloadDescription {
  bufferedBody?: Uint8Array<ArrayBuffer>;
}

export interface ProviderHttpRequest {
  url: string;
  sessionCookies?: Readonly<Record<string, string>>;
  method: string;
  headers: [string, string][];
  body?: string | ArrayBuffer;
  redirect: RequestRedirect;
  keepalive: boolean;
  timeoutMs?: number;
  bufferResponseBytes?: number;
}
