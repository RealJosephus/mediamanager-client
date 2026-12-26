import { skipSegmentLabel, type useSegmentSkip } from '@mediamanager/app-state/timeline';
import { useMessages } from '@mediamanager/i18n/react';
import type { MouseEvent } from 'react';
import { PlayerIcon as Icon } from './icon';

export function SkipSegment({ prompt }: { prompt: NonNullable<ReturnType<typeof useSegmentSkip>> }) {
  const t = useMessages();
  function activate(event: MouseEvent, run: () => void) {
    if (!event.detail) {
      event.currentTarget.closest('.stage, .native-stage, .music-player')?.querySelector<HTMLInputElement>(
        '.timeline-scrubber input, .mm-music-seek-row input, .mm-mini-player-scrub-hit')
        ?.focus({ preventScroll: true });
    }
    run();
  }
  return <div className="skip-media-segment">
    <button type="button" onClick={event => activate(event, prompt.skip)}>
      <span>{prompt.segment.label || t(skipSegmentLabel[prompt.segment.kind])}</span><Icon name="next" size={14} />
    </button>
    <button type="button" aria-label={t('player:dismissSkip')} onClick={event => activate(event, prompt.dismiss)}>
      <Icon name="close" size={14} />
    </button>
  </div>;
}
