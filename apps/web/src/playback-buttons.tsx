import { TransportButtons } from '@mediamanager/app-state/player-controls';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { ComponentProps, ReactNode, Ref } from 'react';
import { SkipButton } from './core-player';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import './playback-buttons.css';

export function PlaybackStart({ ref, label, resume, start, replay, disabled, pending, children }: {
  ref?: Ref<HTMLButtonElement>; label?: string; resume: number; replay?: boolean; disabled?: boolean; pending?: boolean;
  start(fromBeginning: boolean): void; children?: ReactNode;
}) {
  const t = useMessages();
  const text = resume > 0 ? t('library:resumeDevice', { time: formatPlaybackTime(resume) }) : t(replay ? 'common:replay' : 'player:start');
  return <div className="detail-start">
    <button ref={ref} className="start primary" type="button" disabled={disabled} aria-disabled={pending} onClick={pending ? undefined : () => start(false)}
      aria-label={label} aria-description={label && resume > 0 ? text : undefined}>
      <Icon name={replay ? 'reload' : 'play'} /><span>{text}</span>
    </button>
    {resume > 0 && <button className="secondary" type="button" disabled={disabled} aria-disabled={pending}
      onClick={pending ? undefined : () => start(true)}>{t('library:startOver')}</button>}
    {children}
  </div>;
}

type InlineProps = Pick<ComponentProps<typeof TransportButtons>, 'state' | 'back' | 'forward' | 'skip' | 'toggle'>;

export function InlineTransport({ before, children, pending, disabled, className = '', ...props }: InlineProps & {
  before?: ReactNode; children?: ReactNode; pending?: boolean; disabled?: boolean; className?: string;
}) {
  const t = useMessages();
  return <div className={'inline-transport ' + className}>
    {before}
    <TransportButtons {...props} t={t}>
      {button => button.kind === 'skip' ? <SkipButton {...button} pending={pending} /> :
        <IconButton className="inline-toggle" disabled={disabled} aria-disabled={pending}
          onClick={button.press} label={button.label} icon={button.icon} size={23} />}
    </TransportButtons>
    {children}
  </div>;
}
