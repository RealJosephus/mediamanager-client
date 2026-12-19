import { transportStyles } from './transport-style.mjs';

export const feedbackStyles = transportStyles + `
.playback-context {
  position: absolute; z-index: 20; pointer-events: auto; cursor: default; outline: none;
  width: min(226px, calc(100% - 12px)); max-height: calc(100% - 12px); overflow: auto; overscroll-behavior: contain;
  padding: 5px; background: #19191cf7; color: #f5f5f7; border: 1px solid #ffffff24; border-radius: 12px;
  box-shadow: 0 9px 30px #0005, 0 2px 6px #0003; font: 500 14px/1.35 system-ui,sans-serif;
}
.playback-context button {
  display: flex; align-items: center; justify-content: flex-start; gap: 10px; padding: 6px 10px;
  width: 100%; min-height: 34px; border: 0; border-radius: 7px; color: inherit; background: transparent;
  text-align: start; font: inherit; cursor: pointer;
}
.playback-context button svg { width: 17px; height: 17px; flex: none; }
.playback-context button kbd { font: 12px system-ui; margin-inline-start: auto; opacity: .68; }
.playback-context hr { border: 0; height: 1px; background: #ffffff1a; margin: 4px 6px; }
.playback-context button:enabled:is(:hover, :focus-visible) { background: #ffffff17; color: white; outline: none; }
.stage > .player-diagnostics, .native-stage > .player-diagnostics {
  --stats-edge: max(12px, var(--safe-left), var(--safe-right));
  position: absolute; z-index: 5; top: var(--stats-top); inset-inline-start: var(--stats-start, var(--stats-edge));
  max-width: calc(100% - var(--stats-edge) - var(--stats-start, var(--stats-edge))); width: 364px;
  max-height: var(--stats-room); display: flex; flex-direction: column; overflow: hidden;
  font: 13px/1.4 system-ui, sans-serif; font-variant-numeric: tabular-nums; color: var(--mm-ink);
  background: color-mix(in srgb, var(--mm-surface-modal) 94%, transparent);
  border: 1px solid var(--mm-hairline); border-radius: 16px; pointer-events: auto; cursor: auto;
  backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
}
.player-diagnostics[data-inset] { --stats-start: calc(max(var(--float-edge), var(--stats-edge)) + 52px); }
.stage:has(> .player-diagnostics[data-docked]):not([data-controls-locked]) { margin-block-end: var(--stats-space); }
.stage > .player-diagnostics[data-docked] {
  top: calc(100% + 8px); width: 100%; max-height: clamp(160px, 38dvh, 320px);
  background: var(--mm-surface-2); backdrop-filter: none; -webkit-backdrop-filter: none;
}
.player-diagnostics .stats-heading { display: flex; align-items: center; flex: none; gap: 6px; padding-inline: 14px 2px;
  border-block-end: 1px solid var(--mm-hairline); }
.stats-heading strong { flex: 1; min-width: 0; font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
.stats-heading .panel-button {
  display: grid; place-items: center; width: 44px; height: 44px; flex: none; border: 0; padding: 0; border-radius: 50%;
  color: inherit; background: transparent;
}
.stats-heading .panel-button:enabled:is(:hover, :focus-visible) { background: var(--mm-surface-3); }
.stats-body { min-height: 0; overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; touch-action: pan-y;
  mask-image: linear-gradient(transparent, black var(--fade-top, 0px), black calc(100% - var(--fade-bottom, 0px)), transparent); }
.stats-body[data-above] { --fade-top: 12px; }
.stats-body[data-below] { --fade-bottom: 12px; }
.stats-body:focus-visible { outline: 2px solid var(--mm-focus-ring); outline-offset: -2px; }
.player-diagnostics :is(dl,p) { padding: 10px 14px; margin: 0; }
.player-diagnostics dl { display: grid; gap: 5px; }
.player-diagnostics dl div { display: flex; justify-content: space-between; gap: 12px; overflow-wrap: anywhere; }
.player-diagnostics dt { flex: none; max-width: 52%; color: var(--mm-ink-secondary); }
.player-diagnostics dd { margin: 0; text-align: end; font-weight: 500; }
.player-diagnostics dd bdi[dir=ltr] { unicode-bidi: isolate-override; }
.player-diagnostics[data-compact] { flex-direction: row-reverse; }
.player-diagnostics[data-compact] .stats-heading { padding: 0; align-self: flex-start; border: none; }
.player-diagnostics[data-compact] strong { display: none; }
.player-diagnostics[data-compact] .stats-body { flex: 1; }
.player-diagnostics[data-compact] :is(dl,p) { padding-block: 6px; padding-inline: 12px 0; }
:is(.stage,.native-stage):has(> .player-diagnostics[data-in-header]) .player-strip > .osd-title { visibility: hidden; }
.player-diagnostics[data-in-header] { --stats-start: var(--stats-slot); max-width: var(--stats-width); }
.player-diagnostics[data-in-header] .stats-body {
  scroll-snap-type: y proximity; scroll-padding-block: 6px; --fade-top: 6px; --fade-bottom: 6px;
}
.player-diagnostics[data-in-header] dl { padding-inline-start: 8px; grid-template-columns: minmax(0, 1fr); gap: 6px; }
.player-diagnostics[data-in-header] dl div {
  min-height: calc((var(--stats-room) - 8px) / var(--stats-rows) - 6px); scroll-snap-align: start;
  flex-direction: column-reverse; justify-content: center; gap: 0; line-height: 17px;
}
.player-diagnostics[data-in-header] dt { max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.player-diagnostics[data-in-header] dd { text-align: start; font-weight: 600; }
.setting-switch { width: 100%; min-height: var(--control-height); padding: 0; text-align: start; }
.setting-switch small { display: block; color: var(--mm-ink-secondary); }
/* The whole label is clickable. Keyboard and controller focus belongs to the switch. */
button.setting-switch:is(:focus-visible, [data-gamepad] :focus) { outline: none; }
.setting-switch:is(:focus-visible, [data-gamepad] :focus) > .switch-track {
  outline: 2px solid var(--mm-focus-ring); outline-offset: 2px;
}
.switch-track {
  --switch-width: 38px;
  --switch-height: 22px;
  --switch-travel: calc(var(--switch-width) - var(--switch-height));
  display: flex;
  align-items: center;
  flex: none;
  width: var(--switch-width);
  height: var(--switch-height);
  padding: 2px;
  border: 1px solid color-mix(in srgb, var(--mm-ink) 22%, var(--mm-hairline));
  border-radius: var(--mm-radius-full);
  background: var(--mm-surface-3);
  transition: background-color var(--mm-motion-press), border-color var(--mm-motion-press);
}
.switch-track::before {
  content: '';
  height: calc(var(--switch-height) - 6px);
  aspect-ratio: 1;
  background: var(--mm-ink-secondary);
  border-radius: 50%;
  box-shadow: 0 1px 2px rgb(0 0 0 / .28);
  transition: transform var(--mm-motion-press), background-color var(--mm-motion-press);
}
@media (hover: hover) {
  [role=switch]:enabled:hover .switch-track { border-color: var(--mm-ink-secondary); }
}
[role=switch][aria-checked=true] .switch-track {
  background: var(--mm-ink);
  border-color: var(--mm-ink);
}
[role=switch][aria-checked=true] .switch-track::before {
  transform: translateX(var(--switch-travel));
  background: var(--mm-canvas);
}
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
