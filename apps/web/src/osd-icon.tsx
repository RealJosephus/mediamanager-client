import { osdPaths } from '@mediamanager/host-core/player-osd';

export type OsdName = keyof typeof osdPaths;

/** Used by the isolated player as well as the app. No app theme or settings imports. */
export function OsdIcon({ name, size = 20, mirror }: { name: OsdName; size?: number; mirror?: boolean }) {
  return <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false"
    className={mirror ? 'icon mm-svg-icon directional mm-svg-icon--rtl-mirror' : 'icon mm-svg-icon'}
    fill="currentColor" fillRule="evenodd" stroke="none">
    <path d={osdPaths[name]} />
  </svg>;
}
