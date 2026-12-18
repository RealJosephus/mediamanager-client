import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { useSeekKeyboard, type TimelineProps } from './timeline-scrubber';
import { useSeekRange } from './transport-gestures';

export function trackDuration(seconds: number) {
  return formatPlaybackTime(seconds > 0 ? Math.max(1, seconds) : 0);
}

export function useMusicSeek(time: number, duration: number, seek?: (time: number) => void, chapters?: TimelineProps['chapters']) {
  const t = useMessages();
  const { range, position, dragging } = useSeekRange(time, duration, seek);
  const keyboard = useSeekKeyboard(time, duration, chapters, t);
  const elapsed = formatPlaybackTime(position), total = trackDuration(duration);
  return { position, elapsed, total, dragging, range: {
    ...range, ...keyboard.shortcuts, step: 'any',
    'aria-label': t('player:seek'),
    'aria-valuetext': t('player:seekPosition', { position: elapsed, duration: total }),
    onPointerDown(event: PointerEvent<HTMLInputElement>) {
      keyboard.reset();
      range.onPointerDown(event);
    },
    onBlur: keyboard.reset,
    onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
      if (!seek || dragging || event.key.startsWith('MediaTrack')) return;
      const target = keyboard.target(event);
      if (target) seek(target.next);
    },
  } };
}
