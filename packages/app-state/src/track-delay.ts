import { useEffect, useRef, useState } from 'react';

export const delayLimitMs = 100_000;
export type TrackDelays = { audio: number; subtitle: number; secondary?: number };

export function parseDelay(text: string) {
  const clean = text.trim().replace(/^−/, '-');
  if (!/^[+-]?\d+$/.test(clean)) return;
  const n = Number(clean);
  if (Number.isSafeInteger(n) && Math.abs(n) <= delayLimitMs) return n || 0;
}

type Write = (value: number) => void | Promise<void>;

/** Serialize writes to one track on one decoder. While it is busy only the latest target matters. */
export function delayQueue(initial: number, done: (value: number, failed: boolean) => void) {
  let confirmed = initial, active = true, busy = false;
  let next: { value: number; write: Write } | undefined;
  async function submit(value: number, write: Write) {
    if (!active || !Number.isInteger(value) || Math.abs(value) > delayLimitMs) return;
    next = { value, write };
    if (busy) return;
    busy = true;
    try {
      while (active && next) {
        const job = next;
        next = undefined;
        let failed = false;
        try {
          if (job.value !== confirmed) await job.write(job.value);
          confirmed = job.value;
        } catch { failed = true; }
        if (active && !next) done(confirmed, failed);
      }
    } finally { busy = false; }
  }
  return { submit, close() { active = false; next = undefined; } };
}

export function useTrackDelay(initial: number, write: Write, changed?: (milliseconds: number) => void) {
  const [text, setText] = useState(String(initial));
  const [error, setError] = useState<'player:delayRange' | 'player:delayFailed'>();
  const [saving, setSaving] = useState(false);
  const confirmed = useRef(initial);
  const signal = useRef(changed);
  signal.current = changed;
  const queue = useRef<ReturnType<typeof delayQueue> | undefined>(undefined);
  const editing = useRef(false);
  useEffect(() => {
    const current = delayQueue(confirmed.current, (value, failed) => {
      confirmed.current = value;
      if (!editing.current) {
        setText(String(value));
        setError(failed ? 'player:delayFailed' : undefined);
      }
      setSaving(false);
      signal.current?.(value);
    });
    queue.current = current;
    return () => { current.close(); queue.current = undefined; };
  }, []);
  const value = parseDelay(text);
  function submit(next: number | undefined = value) {
    if (next === undefined) { setError('player:delayRange'); return; }
    const bounded = Math.max(-delayLimitMs, Math.min(delayLimitMs, next));
    editing.current = false;
    setSaving(true); setError(undefined); setText(String(bounded));
    void queue.current?.submit(bounded, write);
  }
  function edit(raw: string, instant = false) {
    const next = parseDelay(raw);
    if (instant && next !== undefined) { submit(next); return; }
    editing.current = true;
    setText(raw);
    setError(raw && raw !== '-' && raw !== '+' && next === undefined ? 'player:delayRange' : undefined);
  }
  function cancel() {
    editing.current = false;
    setText(String(confirmed.current)); setError(undefined);
  }
  return { text, value, saving, error, edit, submit, cancel, step(delta: number) { submit((value ?? confirmed.current) + delta); } };
}
