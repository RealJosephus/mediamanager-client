import { invoke } from '@tauri-apps/api/core';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from './icon';
import './window-caption.css';

interface Caption {
  platform: 'windows' | 'macos' | 'linux';
  maximized: boolean;
}

const root = document.documentElement;
const watch = (notify: () => void) => {
  window.addEventListener('caption-change', notify);
  return () => window.removeEventListener('caption-change', notify);
};
export function useWindowCaption() {
  return useSyncExternalStore(watch, () => root.hasAttribute('data-window-caption'));
}

function command(action: string, bounds?: number[]) {
  void invoke('window_caption', { action, bounds }).catch(() => {});
}

function drag(event: MouseEvent) {
  const target = event.target;
  if (event.defaultPrevented || event.button || !(target instanceof Element) ||
    !target.closest('.browser-tab-bar,.mm-topbar,.player-strip,.space-bar:not(.browser-tab-bar + .space-bar)') ||
    target.closest('button,input,textarea,select,a,[role=button],[role=tab],.mm-brand-capsule,[contenteditable]') ||
    document.querySelector('dialog[open]')) return;
  event.preventDefault();
  command(event.detail === 2 ? 'maximize' : 'drag');
}

export function WindowCaption() {
  const t = useMessages();
  const [caption, setCaption] = useState<Caption>();
  const maximize = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window) || new URLSearchParams(location.search).has('mobile')) return;
    let live = true;
    const update = () => {
      void invoke<boolean>('window_caption', { action: 'state' }).then(maximized => {
        if (live) setCaption(value => value && value.maximized !== maximized ? { ...value, maximized } : value);
      }).catch(() => {});
    };
    void invoke<Caption | null>('window_caption', { action: 'attach' }).then(value => {
      if (!live || !value) return;
      const platform = value.platform ?? 'windows';
      setCaption({ ...value, platform });
      root.setAttribute('data-window-caption', platform);
      window.dispatchEvent(new Event('caption-change'));
      window.addEventListener('resize', update);
      if (platform !== 'windows') document.addEventListener('mousedown', drag);
    }).catch(() => {});
    return () => {
      live = false;
      root.removeAttribute('data-window-caption');
      window.removeEventListener('resize', update);
      document.removeEventListener('mousedown', drag);
      command('detach');
    };
  }, []);
  const windows = caption?.platform === 'windows';
  useEffect(() => {
    const button = maximize.current;
    if (!button || !windows) return;
    const measure = () => {
      const r = button.getBoundingClientRect();
      command('layout', !r.width || document.querySelector('dialog[open]') ? undefined :
        [r.left, r.top, r.right, r.bottom].map(v => Math.round(v * devicePixelRatio)));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(button);
    observer.observe(root);
    // A closing dialog can be unmounted before its queued toggle event.
    // Sample after the transition has actually changed the top layer.
    let frame = 0;
    const changed = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    window.addEventListener('resize', measure);
    document.addEventListener('beforetoggle', changed, true);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', measure);
      document.removeEventListener('beforetoggle', changed, true);
      command('layout');
    };
  }, [windows]);
  if (!caption) return null;
  const control = (action: 'minimize' | 'maximize' | 'close') => {
    const name = action === 'maximize' && caption.maximized ? 'restore' : action;
    const label = t(name === 'restore' ? 'common:restoreWindow' : name === 'maximize' ? 'common:maximize' :
      name === 'minimize' ? 'common:minimize' : 'common:close');
    const snap = windows && action === 'maximize';
    return <button type="button" className={'caption-' + action} aria-label={label} title={label}
      ref={action === 'maximize' ? maximize : undefined}
      onPointerEnter={snap ? () => command('hover') : undefined}
      onPointerLeave={snap ? () => command('leave') : undefined}
      onClick={() => command(action)}>
      <Icon name={name === 'minimize' ? 'minus' : name} size={18} />
    </button>;
  };
  return <div className="window-caption" dir="ltr">
    {caption.platform === 'macos' && control('close')}
    {control('minimize')}
    {control('maximize')}
    {caption.platform !== 'macos' && control('close')}
  </div>;
}
