import { useEffect, useRef, useState } from 'react';
import { watchCrop, type FilterCatalog, type FilterPlan, type FilterTarget } from '@mediamanager/host-core/playback-filters';
import type { PlaybackFilterKind } from '@mediamanager/plugin-sdk';

export interface FilterCatalogPort {
  providers(): Promise<FilterCatalog['providers']>;
  plans: FilterCatalog['plans'];
  detect: FilterCatalog['detect'];
  release?(): void;
  close(): void;
}

type Selection = Partial<Record<PlaybackFilterKind, FilterPlan>>;

export function usePlaybackFilters(target: FilterTarget, openCatalog: () => FilterCatalogPort) {
  const [providers, setProviders] = useState<FilterCatalog['providers']>([]);
  const [provider, setProvider] = useState(''), [plans, setPlans] = useState<FilterPlan[]>([]);
  const [selected, setSelected] = useState<Selection>({});
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [mixing, setMixing] = useState(false);
  const api = useRef<{ changeProvider(id: string): void; choose(kind: PlaybackFilterKind, plan?: FilterPlan): void } | null>(null);
  useEffect(() => {
    const port = openCatalog();
    const active: Selection = {};
    let closed = false, queue = Promise.resolve(), crop: AbortController | undefined;
    let mixTimer: ReturnType<typeof setTimeout>;
    let mixGeneration = 0;
    setProvider(''); setPlans([]); setSelected({}); setProviders([]); setBusy(false); setError(''); setMixing(false);
    const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
    const run = (fn: () => Promise<void>) => {
      if (closed) return;
      setBusy(true); setError('');
      queue = queue.then(async () => { if (!closed) await fn(); })
        .catch(reason => { if (!closed) setError(message(reason)); })
        .finally(() => { if (!closed) setBusy(false); });
    };
    async function clear(kind: PlaybackFilterKind) {
      if (kind === 'crop') crop?.abort();
      if (kind === 'resample') { mixGeneration++; clearTimeout(mixTimer); if (!closed) setMixing(false); }
      if (!active[kind]) return;
      await target.execute({ type: 'clear', kind });
      delete active[kind];
      if (!closed) setSelected({ ...active });
    }
    function watchMix() {
      const generation = ++mixGeneration;
      clearTimeout(mixTimer);
      async function tick() {
        try {
          const value = await target.execute({ type: 'mixing' });
          if (closed || generation !== mixGeneration) return;
          setMixing(value === true);
          mixTimer = setTimeout(tick, 500);
        } catch { if (!closed && generation === mixGeneration) run(() => clear('resample')); }
      }
      void tick();
    }
    function dispose() {
      if (closed) return;
      closed = true; api.current = null; crop?.abort(); clearTimeout(mixTimer);
      port.close();
      void queue.then(async () => {
        for (const kind of Object.keys(active) as PlaybackFilterKind[]) await clear(kind).catch(() => {});
      });
    }
    api.current = {
      changeProvider(id) { run(async () => {
        for (const kind of Object.keys(active) as PlaybackFilterKind[]) await clear(kind);
        if (closed) return;
        port.release?.();
        setProvider(id); setPlans([]);
        if (!id) return;
        const next = await port.plans(id, target.kinds);
        if (!closed) { setPlans(next); if (!next.length) setError('No filters are available for this output.'); }
      }); },
      choose(kind, plan) { run(async () => {
        if (!plan) { await clear(kind); return; }
        if (plan.operation.kind !== kind || !target.kinds.includes(kind)) throw new Error('Unsupported playback filter');
        await target.execute({ type: 'set', operation: plan.operation });
        active[kind] = plan;
        if (closed) return;
        setSelected({ ...active });
        if (kind === 'resample') watchMix();
        if (kind === 'crop') {
          crop?.abort(); crop = new AbortController();
          watchCrop(target, plan, port.detect, crop.signal, () => run(async () => {
            await clear('crop'); throw new Error('The source edges could not be measured.');
          }));
        }
      }); },
    };
    void port.providers().then(items => { if (!closed) setProviders(items); })
      .catch(reason => { if (!closed) setError(message(reason)); });
    target.lifetime?.addEventListener('abort', dispose);
    if (target.lifetime?.aborted) dispose();
    return () => { target.lifetime?.removeEventListener('abort', dispose); dispose(); };
  }, [target, openCatalog]);
  return { providers, provider, plans, selected, busy, error, mixing,
    changeProvider: (id: string) => api.current?.changeProvider(id),
    choose: (kind: PlaybackFilterKind, id: string) => api.current?.choose(kind, plans.find(p => p.id === id && p.operation.kind === kind)),
  };
}
