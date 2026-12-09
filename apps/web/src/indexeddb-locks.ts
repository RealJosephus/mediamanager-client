/** Exclusive locks for the SQLite IndexedDB VFS on origins without Web Locks. */
export class IndexedDbLocks {
  readonly #databases = new Map<string, Promise<IDBDatabase>>();

  #open(name: string) {
    let database = this.#databases.get(name);
    if (!database) {
      database = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(`mediamanager-sqlite-lock:${name}`, 1);
        request.onupgradeneeded = () => { request.result.createObjectStore('lock'); };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      this.#databases.set(name, database);
      void database.catch(() => this.#databases.delete(name));
    }
    return database;
  }

  async request<T>(name: string, options: LockOptions, callback: (lock: Lock) => T | PromiseLike<T>): Promise<T> {
    if (options.ifAvailable || options.steal || options.signal || options.mode === 'shared') {
      throw new Error('The SQLite IndexedDB VFS requires exclusive locks.');
    }
    const database = await this.#open(name);
    return new Promise<T>((resolve, reject) => {
      const transaction = database.transaction('lock', 'readwrite');
      const store = transaction.objectStore('lock');
      let result: Promise<T> | undefined;
      let finished = false;
      transaction.onabort = () => reject(transaction.error ?? new Error('SQLite storage lock was interrupted.'));
      transaction.oncomplete = () => resolve(result!);

      // The first successful request owns the store's exclusive transaction.
      // Keep it active while SQLite commits on its separate database. A terminated
      // worker releases the transaction automatically, without an expiring lease.
      const hold = () => {
        store.get(0).onsuccess = () => {
          if (!result) {
            result = Promise.resolve().then(() => callback({ name, mode: 'exclusive' }));
            void result.then(() => { finished = true; }, () => { finished = true; });
          }
          if (!finished) hold();
        };
      };
      hold();
    });
  }

  async close() {
    const databases = await Promise.allSettled(this.#databases.values());
    this.#databases.clear();
    for (const result of databases) if (result.status === 'fulfilled') result.value.close();
  }
}
