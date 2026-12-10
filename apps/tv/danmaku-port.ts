// All messages are metadata or comment text. The host chooses the service implementation
// (and therefore the account scope) when the VM is created.
export interface CommentVM { exchange(message: string): Promise<string>; release(): void }
export function commentPort(vm: CommentVM, service: (name: string, args: unknown[]) => Promise<unknown>, dispose: () => void) {
  const pending = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void }>();
  let serial = 0, closed = false, queue = Promise.resolve();
  function close() {
    if (closed) return;
    closed = true;
    dispose();
    for (const waiter of pending.values()) waiter.reject(new Error('closed'));
    pending.clear();
    void queue.finally(() => vm.release());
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
    }).catch(close);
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
