import { feedbackStyles } from './feedback.mjs';

export const skin = `
:host { all: initial; position: absolute !important; inset: 0 !important; display: block !important;
  z-index: 2147483600 !important; pointer-events: none; direction: inherit; color-scheme: dark; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.stage { position: absolute; inset: 0; overflow: hidden; color: #e5e5ea; font: 500 15px/1.35 system-ui,sans-serif;
  font-variant-numeric: tabular-nums; isolation: isolate; container: player / size;
  --safe-left: env(safe-area-inset-left, 0px); --safe-right: env(safe-area-inset-right, 0px);
  --safe-top: env(safe-area-inset-top, 0px); --safe-bottom: env(safe-area-inset-bottom, 0px);
  --mm-surface-modal: #141416; --mm-ink: #f5f5f7; --mm-outline-subtle: #ffffff50; --mm-hairline: #ffffff20; }
.stage, button { user-select: none; -webkit-user-select: none; -webkit-tap-highlight-color: transparent; }
.surface, .picture-dimmer, .overlay, .cover { position: absolute; inset: 0; }
.surface { pointer-events: auto; touch-action: none; -webkit-touch-callout: none; }
.picture-dimmer { background: black; pointer-events: none; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.player-strip { position: absolute; z-index: 1; inset: var(--safe-top) var(--safe-right) auto var(--safe-left);
  padding: 12px; display: flex; align-items: center; }
.player-tools { margin-inline-start: auto; }
.player-strip .panel-button, .transport-menus .panel-button { width: 44px; height: 44px; padding: 0; }
@media (prefers-reduced-motion:no-preference) {
  .overlay { transition: opacity 120ms ease-out; }
  .stage[data-idle] .overlay { transition: opacity 500ms ease; }
  aside { animation: reveal 180ms ease-out; }
  @keyframes reveal { from { opacity: 0; transform: translateY(4px); } }
}
.stage[data-idle] { cursor: none; }
.stage[data-idle] .overlay { opacity: 0; }
.stage[data-idle] .overlay * { pointer-events: none; }
.stage[data-controls-locked] .controls, .stage[data-controls-locked] .player-strip { display: none; }
button, .timeline-scrubber, .opacity { pointer-events: auto; touch-action: manipulation; cursor: pointer; }
button { min-width: 44px; min-height: 44px; padding: 8px; border: 0; border-radius: 22px; background: transparent;
  color: inherit; font: inherit; display: inline-flex; gap: 8px; align-items: center; justify-content: center; }
button:focus-visible, [role=slider]:focus-visible { outline: 2px solid transparent; outline-offset: -2px; }
button:disabled { opacity: .6; cursor: default; }
@media (hover: hover) { button:hover:enabled { background: #ffffff20; } }
button svg { width: 24px; height: 24px; flex: none; }
.heading, .opacity { display: flex; gap: 4px; align-items: center; }
.stage button:enabled:focus-visible { color: #0a0a0a; background-color: #fff; }
[dir=rtl] [data-glyph=back] svg, [dir=rtl] [data-opens] svg { transform: scaleX(-1); }
${feedbackStyles}
[aria-pressed=true].theater { background-color: #454549; }
.timeline-scrubber { touch-action: none; }
.timeline-heatmap svg, .timeline-heatmap canvas { position: absolute; top: 0; width: 100%; height: 100%; }
.timeline-heatmap path { fill: #ffffff3d; stroke: white; stroke-width: 1.15; vector-effect: non-scaling-stroke; }
.timeline-rail { background: linear-gradient(var(--timeline-direction, to right), #ffffff80 var(--cached), #ffffff55 var(--cached)); }
.seek-preview { position: absolute; bottom: 46px; left: clamp(42px, var(--preview-x), calc(100% - 42px));
  transform: translateX(-50%); padding: 4px 12px; background: #171719; border-radius: 20px;
  pointer-events: none; font-size: 12px; text-align: center; white-space: nowrap; }
.seek-preview[data-touch] { bottom: 68px; }
.level-error { position: absolute; bottom: 100%; padding: 6px 12px; background: #141416; border-radius: 8px; }
.transport-feedback { max-width: 88%; white-space: normal; text-align: center; }
.controls:has(.seek-preview, .mm-vol-group[data-volume-open], .mm-vol-group :focus-visible) .osd-title { visibility: hidden; }
@media (prefers-reduced-motion:no-preference) {
  .playback-flash { animation-name: playback-flash, playback-expand; }
  .timeline-rail, .timeline-handle { transition: transform 140ms ease-out; }
}
.stage:has(.gesture-level[data-active]) :is(.player-strip, .controls) { opacity: 0; }
.cover { pointer-events: auto; z-index: 6; }
aside {
  left: var(--menu-x); top: var(--menu-top); bottom: var(--menu-bottom);
  position: absolute; width: min(calc(100% - 28px),var(--width,288px));
  max-height: min(368px,calc(100% - 72px - env(safe-area-inset-top) - env(safe-area-inset-bottom)));
  background: #141416f5; color: #f5f5f7; border: 1px solid #ffffff20; border-radius: 16px; padding: 6px;
  box-shadow: 0 12px 32px #0006; outline: none;
  -webkit-backdrop-filter:blur(20px); backdrop-filter:blur(20px); display:flex; flex-direction:column;
}
aside[data-menu=quality] { --width: 248px; }
.heading { flex: none; font-size: 15px; font-weight: 600; padding-inline-end: 8px; }
.heading button { border-radius: 10px; }
.heading svg { width: 19px; height: 19px; }
.heading span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.items { overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.stage { --mm-ink-secondary: #acacb0; --mm-radius-full: 999px; --mm-surface-3: #242426; --mm-canvas: #0a0a0a;
  --mm-motion-press: 110ms; --mm-focus-ring: white; }
.items .setting-switch { display: flex; padding: 0 12px; min-height: 44px; border-radius: 10px; justify-content: space-between; }
.stage .player-diagnostics { max-height: calc(100% - 132px); pointer-events: auto; cursor: auto; }
.stage[data-controls-locked] .player-diagnostics { display: none; }
@container player (height < 280px) {
  .stage > .player-diagnostics { top: 6px; max-height: calc(100% - 62px); font-size: 11px; padding: 6px 10px; }
}
.items > button { border-radius: 10px; width: 100%; text-align: start; justify-content: space-between; padding-inline: 12px; overflow-wrap: anywhere; }
.items > button svg { width: 17px; height: 17px; }
.items button[aria-pressed=true] { font-weight: 650; color: white; background: #ffffff14; }
.items p { margin: 8px 12px; font-size: 14px; color: #c5c5ca; }
.opacity { height:44px; padding:8px; flex-wrap:nowrap; }
.opacity input { flex:1; min-width: 48px; height: 44px; accent-color: white; }
@container transport (width < 536px) {
  .transport-row > .theater, .mm-vol-group { display: none; }
}
@container transport (width < 320px) {
  .transport-row .choice-trigger { display: none; }
}
@container transport (width < 200px) {
  .transport-row > .picture-in-picture { display: none; }
}
@container player (height < 300px) {
  .overlay[inert] { opacity: 0; }
  .cover { display: grid; grid-template: minmax(0,1fr) / minmax(0,1fr); place-items: center; padding: 8px; background: #0005; }
  aside { position: relative; inset: auto; width: min(100%, 324px); max-height: 100%; min-height: 0; }
  .items > button { min-height: 40px; }
  .heading button { min-height: 40px; min-width: 40px; }
}
`;
