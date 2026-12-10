// The host binds services and their account scope before exchanging messages.
export interface CommentVM { exchange(message: string): Promise<string>; release(): void | Promise<void> }
export function commentPort(vm: CommentVM, service: (name: string, args: unknown[]) => Promise<unknown>, dispose: () => void) {
  const pending = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void }>();
  let serial = 0, closed = false, queue = Promise.resolve();
  let released: Promise<void>;
  function close() {
    if (closed) return released;
    closed = true;
    released = queue.then(() => vm.release());
    dispose();
    for (const waiter of pending.values()) waiter.reject(new Error('closed'));
    pending.clear();
    return released;
  }
  function send(input: object) {
    if (closed) return;
    queue = queue.then(async () => {
      if (closed) return;
      const output = JSON.parse(await vm.exchange(JSON.stringify(input)));
      if (closed) return;
      for (const msg of output) {
        if ('reply' in msg) {
          const waiter = pending.get(msg.reply);
          pending.delete(msg.reply);
          if (msg.error) waiter?.reject(new Error(msg.error));
          else waiter?.resolve(msg.value);
        } else {
          void service(msg.service, msg.args).then(value => send({ reply: msg.id, value }),
            () => send({ reply: msg.id, error: 'request' }));
        }
      }
    }).catch(() => { void close(); });
  }
  return {
    close,
    call<T>(method: string, ...args: unknown[]): Promise<T> {
      if (closed) return Promise.reject(new Error('closed'));
      const id = ++serial;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve: value => resolve(value as T), reject });
        send({ method, args, id });
      });
    },
  };
}
