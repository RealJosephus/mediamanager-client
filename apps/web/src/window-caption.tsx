import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';

interface Caption {
  minimize: string;
  maximize: string;
  restore: string;
  close: string;
  maximized: boolean;
}

export function hasWindowCaption() {
  return '__TAURI_INTERNALS__' in window && navigator.userAgent.includes('Windows');
}

// Only the trusted desktop webview has access to window commands. Wry
// dispatches native non-client gestures for the blank parts of the strip.
export function WindowCaption() {
  const [caption, setCaption] = useState<Caption>();
  useEffect(() => {
    if (!hasWindowCaption()) return;
    let live = true;
    const update = () => {
      void invoke<boolean>('window_caption', { action: 'state' }).then(maximized => {
        if (live) setCaption(value => value && value.maximized !== maximized ? { ...value, maximized } : value);
      }).catch(() => {});
    };
    void invoke<Caption | null>('window_caption', { action: 'attach' }).then(value => {
      if (!live || !value) return;
      setCaption(value);
      window.addEventListener('resize', update);
    }).catch(() => {});
    return () => {
      live = false;
      window.removeEventListener('resize', update);
      void invoke('window_caption', { action: 'detach' }).catch(() => {});
    };
  }, []);
  if (!caption) return null;
  const control = (action: 'minimize' | 'maximize' | 'close', d: string) => {
    const label = action === 'maximize' && caption.maximized ? caption.restore : caption[action];
    return <button type="button" className={'caption-' + action} aria-label={label} title={label}
      onClick={() => void invoke('window_caption', { action }).catch(() => {})}>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true"><path d={d} /></svg>
    </button>;
  };
  return <div className="window-caption" dir="ltr">
    {control('minimize', 'M1 6.5h10')}
    {control('maximize', caption.maximized ? 'M3.5 3V1.5h7v7H9M1.5 3.5h7v7h-7z' : 'M1.5 1.5h9v9h-9z')}
    {control('close', 'M1.5 1.5l9 9m0-9-9 9')}
  </div>;
}
