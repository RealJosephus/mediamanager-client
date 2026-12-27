import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { directPlaybackFailure } from '@mediamanager/app-state/video';
import { useMessages } from '@mediamanager/i18n/react';
import { Icon } from './icon';
import { IconButton } from './library-heading';

export type PlaybackProblem = ReturnType<typeof directPlaybackFailure> | 'home:streamUnavailable' | 'diagnostics:immersiveFailed'
  | 'player:subtitleOutputLimited' | 'library:reportError' | 'library:tapToPlay' | 'library:trackError' | 'library:outputError' | 'library:liveTapToPlay';

export function playbackErrorText(t: ReturnType<typeof useMessages>, code: PlaybackProblem) {
  return typeof code === 'string' ? t(code) : t('diagnostics:mediaHttp', code);
}

export function PlaybackErrorCard({ stage, title, code, details, onRetry, disabled, children }: {
  stage: RefObject<HTMLElement | null>;
  title?: string;
  code: PlaybackProblem;
  details?: readonly [string, string][];
  onRetry?(): void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const t = useMessages();
  const [copied, setCopied] = useState<boolean>();
  const [expanded, setExpanded] = useState(false);
  const retry = useRef<HTMLButtonElement>(null);
  const ready = !!onRetry && !disabled;
  useLayoutEffect(() => {
    const frame = stage.current, button = retry.current, focused = document.activeElement;
    if (!ready || !button || (focused !== document.body && focused !== frame?.closest('dialog') && !frame?.contains(focused))) return;
    // Keep the title in view when it fits, with priority given to the actions in landscape.
    const scroll = frame?.closest<HTMLElement>('.detail-scroll');
    if (scroll) {
      const actions = button.parentElement ?? button;
      const bottom = actions.getBoundingClientRect().bottom - scroll.getBoundingClientRect().top + scroll.scrollTop;
      scroll.scrollTop = Math.max(0, bottom + 24 - scroll.clientHeight);
    }
    button.focus();
  }, [ready, stage]);

  const errorCode = typeof code === 'string' ? code.replace(/^(library|diagnostics|player|home):/, '') : 'HTTP ' + code.status;
  const rows = [[t('diagnostics:errorCode'), errorCode], ...(details ?? [])];
  return <div className="mm-player-error-card">
    {title && <h1 dir="auto">{title}</h1>}
    <p role="alert" className="error">{playbackErrorText(t, code)}</p>
    <IconButton icon="info" label={t('library:diagnosticDetails')} aria-expanded={expanded} onClick={() => setExpanded(open => !open)} />
    {onRetry && <div className="mm-player-error-actions">
      <button type="button" ref={retry} className="primary" disabled={disabled} onClick={onRetry}>
        <Icon name="reload" />{t('common:retry')}
      </button>
      {children}
    </div>}
    {expanded && <div className="mm-player-error-diag">
      <dl>{rows.map(([label, value]) =>
        <div key={label}><dt>{label}</dt><dd><bdi dir="ltr">{value}</bdi></dd></div>)}</dl>
      {typeof navigator.clipboard?.writeText === 'function' && <button type="button" className="secondary"
        onClick={async () => {
          try { await navigator.clipboard.writeText(rows.map(([label, value]) => label + '  ' + value).join('\n')); setCopied(true); }
          catch { setCopied(false); }
        }}><Icon name="copy" size={16} />{t('library:copyDiagnostics')}</button>}
      {copied !== undefined && <span role="status">{t(copied ? 'common:copied' : 'workspace:copyFailed')}</span>}
    </div>}
  </div>;
}
