// Capture progress without recording request URLs, headers, form inputs or user text.
// Never retry navigation or UI actions here. In particular, a sign-in may have committed.
function observe(page) {
  const events = {};
  const pending = new Set();
  const handlers = new Map();
  function count(key) { events[key] = (events[key] ?? 0) + 1; }
  function listen(name, handler) {
    handlers.set(name, handler);
    page.on(name, handler);
  }
  for (const name of ['domcontentloaded', 'load', 'crash', 'close', 'pageerror', 'worker']) listen(name, () => count(name));
  listen('request', request => pending.add(request));
  listen('response', response => count(response.request().resourceType() + ':' + response.status()));
  listen('requestfinished', request => pending.delete(request));
  listen('requestfailed', request => { pending.delete(request); count(request.resourceType() + ':failed'); });
  const libraryWorkers = () => page.workers().filter(worker => worker.url().includes('library-worker'));
  // Keep the worker's own message loop observable without intercepting commands,
  // reading their arguments or changing the order of application handlers.
  const workers = libraryWorkers();
  for (const worker of workers) {
    void worker.evaluate(() => {
      if (performance.getEntriesByName('library-observed').length) return;
      performance.mark('library-observed');
      addEventListener('message', event => {
        const method = event.data?.method;
        if (method === 'connectSlot' || method === 'restorePersistedState' || method === 'detectSource') {
          performance.mark('library-' + method);
        }
      });
    }).catch(() => undefined);
  }
  return {
    async report() {
      const stalled = [...pending].map(request => request.resourceType());
      const documentState = await page.locator('body').evaluate(async body => ({
        ready: body.ownerDocument.readyState,
        visibility: body.ownerDocument.visibilityState,
        controlled: Boolean(navigator.serviceWorker?.controller),
        alerts: body.querySelectorAll('[role=alert]').length,
        busy: body.querySelectorAll('[aria-busy=true]').length,
        ...(body.querySelector('.server-login') && {
          locks: await navigator.locks?.query().then(({ held, pending }) => {
            const counts = entries => ({
              opening: entries.filter(lock => lock.name.startsWith('mediamanager-sqlite:open:')).length,
              opfs: entries.filter(lock => lock.name.startsWith('ahp:')).length,
              idb: entries.filter(lock => lock.name.startsWith('lock##')).length,
              workers: entries.filter(lock => lock.name.startsWith('.ahp-')).length,
            });
            return { held: counts(held), pending: counts(pending) };
          }).catch(() => undefined),
          submissions: Number(body.dataset.loginSubmissions ?? 0),
          detecting: !!body.querySelector('.server-probing'),
          identified: !!body.querySelector('.server-detection[data-matched]'),
          submitting: !!body.querySelector('.login-actions button.primary:disabled'),
          invalid: body.querySelectorAll('.server-login [aria-invalid=true]').length,
        }),
        comments: body.querySelector('.danmaku-panel [role=switch]')?.getAttribute('aria-checked'),
        transfers: body.querySelector('.mm-transfer') ? {
          clicks: Number(body.dataset.transferClicks ?? 0),
          failed: body.querySelectorAll('.mm-transfer [role=alert]').length,
          disabled: body.querySelectorAll('.mm-transfer button:disabled').length,
        } : undefined,
        commentStatus: !!body.querySelector('.danmaku-status [role=status]'),
        canvas: !!body.querySelector('.danmaku-overlay canvas'),
      }), undefined, { timeout: 1500 }).catch(() => null);
      const progress = await Promise.all(libraryWorkers().map(worker => Promise.race([
        worker.evaluate(() => Object.fromEntries(['observed', 'detectSource', 'connectSlot', 'restorePersistedState']
          .map(key => [key, performance.getEntriesByName('library-' + key).length]))).catch(() => 'closed'),
        new Promise(resolve => setTimeout(() => resolve('unresponsive'), 1500)),
      ])));
      return { events, stalled, documentState, progress };
    },
    close() { for (const [name, handler] of handlers) page.off(name, handler); },
  };
}

export async function observeStep(t, stage, pages, operation, details = () => ({})) {
  const observers = pages.map(observe);
  try {
    return await operation();
  } catch (error) {
    const reports = await Promise.all(observers.map(observer => observer.report()));
    t.diagnostic(JSON.stringify({ stage, reports, ...details() }));
    throw error;
  } finally {
    for (const observer of observers) observer.close();
  }
}
