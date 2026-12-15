import { transportStyles } from './transport-style.mjs';

export const feedbackStyles = transportStyles + `
.seek-cancel {
  position: absolute; z-index: 5; inset: 0 0 auto; display: grid; align-items: end; justify-items: center;
  pointer-events: none; color: white; font-size: 14px; font-weight: 550; border-bottom: 1px dashed #fff6;
  background: linear-gradient(transparent, #0004);
}
.seek-cancel span { background: #111116e6; border-radius: 20px; padding: 6px 14px; margin-block-end: 6px; }
.seek-cancel[data-active] { border-bottom: 2px solid #fff; background: linear-gradient(#0002, #ffffff3d); }
.seek-cancel[data-active] span { color: #141416; background: #fff; }
:is(.stage,.native-stage):has(> .seek-cancel:not([hidden])) .transport-feedback { top: 46%; }
[data-short-picture] > .seek-cancel { font-size: 12px; }
[data-short-picture] > .seek-cancel span { padding: 4px 10px; }
.playback-boost {
  position: absolute; z-index: 4; left: 50%; top: max(calc(var(--safe-top, env(safe-area-inset-top)) + 12px), 10%);
  transform: translateX(-50%); pointer-events: none; padding: 9px 18px; border-radius: 22px;
  background: rgb(12 12 16 / 76%); color: white; font: 600 14px/20px system-ui, sans-serif;
  white-space: nowrap; box-shadow: inset 0 0 0 1px #ffffff1a, 0 2px 10px #0002;
}
.playback-boost > span { display: flex; align-items: center; gap: 9px; }
.playback-boost > span::before {
  content: ''; width: 29px; height: 12px; background: currentColor;
  clip-path: polygon(0 0, 31% 50%, 0 100%, 0 0, 34% 0, 65% 50%, 34% 100%, 34% 0, 69% 0, 100% 50%, 69% 100%, 69% 0);
}
@media (prefers-reduced-motion: no-preference) {
  .playback-boost > span {
    -webkit-mask: linear-gradient(105deg, #0009 35%, black 47% 53%, #0009 65%) 100% 0 / 280% 100% no-repeat;
    mask: linear-gradient(105deg, #0009 35%, black 47% 53%, #0009 65%) 100% 0 / 280% 100% no-repeat;
    animation: boost-sweep var(--boost-cycle) linear infinite;
  }
  @keyframes boost-sweep { to { -webkit-mask-position: 0 0; mask-position: 0 0; } }
}
.gesture-level {
  position: absolute; z-index: 5; top: 50%; transform: translateY(-50%);
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  box-sizing: border-box; gap: 12px; padding: 17px 0 11px; width: 40px;
  height: clamp(100px, 42%, 168px); max-height: 76%; border-radius: 22px;
  color: #fff; background: rgb(16 16 19 / 78%); box-shadow: inset 0 0 0 1px #ffffff18, 0 3px 14px #0002;
  -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
  pointer-events: none; visibility: hidden; opacity: 0;
  transition: opacity 160ms ease 200ms, visibility 0s linear 360ms;
}
.gesture-level[data-kind=brightness] { left: max(18px, calc(var(--safe-left, env(safe-area-inset-left)) + 10px)); }
.gesture-level[data-kind=volume] { right: max(18px, calc(var(--safe-right, env(safe-area-inset-right)) + 10px)); }
.gesture-level[data-active] { visibility: visible; opacity: 1; transition-delay: 0s; }
.gesture-level > span { position: relative; flex: 1; width: 5px; background: #ffffff47; border-radius: 6px; }
.gesture-level > span::before, .gesture-level > span::after {
  content: ''; position: absolute; background: currentColor; border-radius: inherit;
}
.gesture-level > span::before { inset: auto 0 0; height: var(--level); }
.gesture-level > span::after {
  bottom: var(--level); left: 50%; width: 11px; height: 11px; transform: translate(-50%,50%);
  box-shadow: 0 1px 5px #0004;
}
.gesture-level > svg { width: 20px; height: 20px; flex: none; }
@media (prefers-reduced-motion: no-preference) {
  .gesture-level[data-kind=brightness] { --shift: -8px; }
  .gesture-level[data-kind=volume] { --shift: 8px; }
  .gesture-level[data-active] { animation: level-enter 140ms ease-out; }
  @keyframes level-enter { from { transform: translate(var(--shift),-50%); } }
}
`;
