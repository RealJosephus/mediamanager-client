import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { bookProgress, type BookState } from './reading.ts';
import type { SourceBookProgressInput } from '@mediamanager/plugin-sdk';

export function useReaderProgress(book: BookState, save: (progress: SourceBookProgressInput) => Promise<void>) {
  const latest = useRef<SourceBookProgressInput | undefined>(undefined);
  const completed = useRef(book.finished === true);
  const marking = useRef(false), alive = useRef(false), leaving = useRef(false);
  const [finished, setFinished] = useState(completed.current);
  // A restored position is queued for sync once its page is ready. Don't offer
  // a retry until that attempt actually fails.
  const [failure, setFailure] = useState<'local' | 'failed'>();
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(false), [exiting, setExiting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [queue] = useState(() => bookProgress(async position => {
    if (alive.current) setSaving(true);
    try {
      await save(position);
      if (position.finished) { completed.current = true; marking.current = false; }
    } finally { if (alive.current) setSaving(false); }
  }));
  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    try {
      await queue.flush();
      if (alive.current) { setFailure(undefined); setConfirm(false); }
      return true;
    } catch (reason) {
      // Only a confirmed completion may follow subsequent page turns.
      if (marking.current && latest.current) {
        marking.current = false;
        queue.remember(latest.current, completed.current);
        if (alive.current) setFinished(completed.current);
      }
      if (alive.current) setFailure(reason instanceof Error && reason.message === 'reader-local' ? 'local' : 'failed');
      return false;
    }
  }, [queue]);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(timer.current);
      if (!leaving.current) void flush();
    };
  }, [flush]);

  const accept = useCallback((location: SourceBookProgressInput, changed: boolean) => {
    if (leaving.current || !alive.current) return;
    const retry = !latest.current && book.pendingSync;
    latest.current = location;
    if (!changed && !retry) return;
    queue.remember(location, completed.current || marking.current);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { void flush(); }, 500);
  }, [queue, book.pendingSync, flush]);
  function finish() {
    if (!latest.current || leaving.current || marking.current || completed.current) return;
    marking.current = true;
    setFinished(true);
    queue.remember(latest.current, true);
    void flush();
  }
  const exit = useCallback(async (discard = false) => {
    if (leaving.current) return false;
    leaving.current = true;
    setExiting(true);
    clearTimeout(timer.current);
    if (discard) queue.discard();
    if (discard || await flush()) return true;
    leaving.current = false;
    if (alive.current) { setExiting(false); setConfirm(true); }
    return false;
  }, [queue, flush]);
  // The source only reports a local copy after writing the current position to storage.
  const feedback = failure === 'local'
    ? { message: 'reader:local', title: 'reader:syncQuestion', leave: 'reader:back', retry: 'reader:retrySync', danger: false } as const
    : { message: 'reader:failed', title: 'reader:unsaved', leave: 'reader:discard', retry: 'reader:retry', danger: true } as const;
  return { accept, finished, finish, failure, feedback, saving, flush, exit, exiting, leaving, confirm, stay: () => setConfirm(false) };
}
