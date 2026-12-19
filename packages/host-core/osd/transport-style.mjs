import { osdControl, osdScrims } from './controls.mjs';

const scrim = stops => stops.map(({ offset, opacity }) => `rgba(0,0,0,${opacity}) ${offset * 100}%`).join(', ');

const seeking = '.seek-preview, .timeline-scrubber[data-dragging=true]';
const adjusting = `:is(.stage,.native-stage):has(${seeking}, .mm-vol-group[data-volume-open], .mm-vol-group :focus-visible, .level-volume:active)`;

// One stylesheet for the app transport and the isolated video surface.
export const transportStyles = `
.player-strip.native-header {
  position: relative; z-index: 4; flex: none; display: flex; flex-flow: row nowrap; align-items: center;
  --strip-control-gap: 6px; gap: var(--strip-control-gap); justify-content: flex-start; min-width: 0; color: #e5e5ea; container-type: inline-size;
}
.player-strip.native-header > button:first-of-type { margin-inline-start: 0; }
.stage > .player-strip, .stage > .overlay > .player-strip { position: absolute; inset: var(--safe-top, 0px) var(--safe-right, 0px) auto var(--safe-left, 0px);
  padding: 6px; }
.player-strip[data-compact] .player-tools [data-panel=headset] { display: none; }
/* The window caption and safe padding are outside the usable button row. */
@container (width < 294px) {
  .player-strip .player-tools :is([data-panel=comments], [data-panel=tracks]) { display: none; }
}
.player-strip .panel-button, .transport-menus .panel-button, .player-drawer .panel-button {
  display: grid; flex: none; place-items: center; width: 44px; height: 44px; min-height: 44px; padding: 0;
  color: inherit; border-radius: 50%;
}
.transport-row > button { flex: none; padding: 0; display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; }
/* The controls avoid the cutout. The scrim covers the full picture, including the native stage padding. */
.player-strip::before {
  content: ''; pointer-events: none; position: absolute; z-index: -1;
  inset: calc(0px - var(--safe-top, 0px) - var(--strip-gap, 0px))
    calc(0px - var(--safe-right, 0px) - var(--strip-gap, 0px)) -24px
    calc(0px - var(--safe-left, 0px) - var(--strip-gap, 0px));
  background: linear-gradient(180deg, ${scrim(osdScrims.top)});
}
[data-short-picture] .player-strip::before { bottom: 0; }
.controls {
  --edge-gap: 10px;
  --bar-left: max(var(--edge-gap), var(--safe-left));
  --bar-right: max(var(--edge-gap), var(--safe-right));
  --bar-bottom: max(var(--edge-gap), var(--safe-bottom));
  position: absolute; z-index: 1; inset: auto var(--bar-right) var(--bar-bottom) var(--bar-left);
  container: transport / inline-size; padding-inline: 4px; color: white;
}
.controls::before {
  content: ''; pointer-events: none; position: absolute; z-index: -1;
  inset: -112px calc(-1 * var(--bar-right)) calc(-1 * var(--bar-bottom)) calc(-1 * var(--bar-left));
  background: linear-gradient(0deg, ${scrim(osdScrims.bottom)});
}
[data-short-picture] .controls::before { top: -58px; }
.locked-actions, .transport-feedback { position: absolute; z-index: 4; background: #0a0a0ae6; color: #e5e5ea; border-radius: 24px; }
.locked-actions {
  inset-inline-start: max(24px, var(--safe-left)); inset-block-end: max(20px, var(--safe-bottom));
  background: #101013c9; box-shadow: inset 0 0 0 1px #ffffff26; backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
}
.locked-actions button { min-height: 48px; display: flex; align-items: center; gap: 8px; padding: 0 24px; border-radius: inherit; color: #fff; font-weight: 550; text-shadow: 0 1px 5px #000b; }
:is(.stage,.native-stage) { --float-bottom: 154px; --skip-bottom: 100px; --float-edge: 24px; }
:is(.stage,.native-stage):has(.controls > .osd-title bdi) { --float-bottom: 174px; }
:is(.stage,.native-stage):not([data-short-picture]):has(.timeline-heatmap:not(:empty)) { --float-bottom: 196px; --skip-bottom: 122px; }
[data-short-picture]:is(.stage,.native-stage) { --skip-bottom: 96px; --float-edge: 12px; }
[data-short-picture] .timeline-heatmap { height: 16px; }
@media (max-width: 639px) {
  :is(.stage,.native-stage) { --float-edge: 12px; }
  .locked-actions { inset-inline-start: max(12px, var(--safe-left)); inset-block-end: max(16px, var(--safe-bottom)); }
}
.transport-row .transport-lock {
  position: absolute; inset-block-end: calc(var(--float-bottom) + var(--safe-bottom) - var(--bar-bottom));
  inset-inline-start: calc(max(var(--float-edge), var(--safe-left)) - var(--bar-left));
}
/* If back and lock no longer fit vertically, dock lock in the action row. */
[data-short-picture] .transport-row .transport-lock { position: static; background-color: ${osdControl}; }
@container transport (width < 400px) {
  [data-short-picture] .transport-row:has(.transport-lock:not([hidden])):has(.picture-in-picture) .mm-vol-group { display: none; }
}
@container transport (width < 352px) {
  [data-short-picture] .transport-row:has(.transport-lock:not([hidden])):has(.next-episode,.next-chapter) .transport-skip { display: none; }
}
.transport-skip svg { direction: ltr; }
.transport-feedback { left: 50%; top: 38%; transform: translate(-50%, -50%); pointer-events: none; white-space: nowrap;
  padding: 8px 16px; font-size: 16px; font-variant-numeric: tabular-nums; }
.playback-flash {
  position: absolute; z-index: 3; inset: 0; margin: auto; width: clamp(52px, 11%, 100px); aspect-ratio: 1;
  max-width: 26vh; height: auto; max-height: 100%; align-self: center; display: grid; place-items: center;
  border-radius: 50%; color: white; background: rgb(0 0 0 / 58%); pointer-events: none;
  animation: playback-flash 800ms ease-in-out both;
}
.playback-flash svg { width: 70%; height: 70%; }
@keyframes playback-flash {
  0%, 38% { opacity: 1; }
  100% { opacity: 0; }
}
:where(html:not([data-reduced-motion]),:host) .playback-flash { animation-name: playback-flash, playback-expand; }
@keyframes playback-expand { from { transform: scale(.88); } 38% { transform: scale(1); } to { transform: scale(1.12); } }
.timeline-row, .transport-row { display: flex; align-items: center; gap: 4px; }
.timeline-row { position: relative; padding-inline: 10px; gap: 12px; }
.timeline-row > .time, .transport-row .choice-trigger { font-weight: 550; text-shadow: 0 1px 4px #000b; }
.timeline-row > .time {
  display: flex; align-items: center; justify-content: flex-start; min-height: 44px; min-width: 44px; padding: 0;
  background: transparent; color: white; font-size: clamp(14px, 2cqi, 18px);
}
.timeline-row .time-duration { color: #fffc; font-size: .88em; font-weight: 450; }
.controls:has(.time[data-live]) { display: flex; flex-wrap: wrap; }
.controls:has(.time[data-live]) .transport-row { flex: 1 1 auto; }
.timeline-row > .time[data-live] { gap: 7px; letter-spacing: .04em; font-weight: 700; }
.time[data-live]::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: #ff5149; box-shadow: 0 1px 5px #000a; }
.osd-title {
  pointer-events: none; text-shadow: 0 1px 6px #000b;
  display: grid; grid-template-columns: minmax(0, 1fr); justify-items: start; gap: 3px; line-height: 1.2;
}
.controls > .osd-title { position: absolute; inset-inline: 14px 18%; bottom: 100%; }
.player-strip > .osd-title { flex: 1 1 0; min-width: 0; padding-inline: 8px; gap: 2px; }
.player-strip > .osd-title:first-child { padding-inline-start: 10px; }
/* Give the title its own line when shortcuts would consume most of it.
   Short inline pictures keep a single row clear of the timeline. */
:is(.stage,.native-stage):not([data-short-picture]) .player-strip[data-compact]:has(> .osd-title) {
  flex-wrap: wrap; row-gap: 6px;
}
@container (width < 420px) {
  /* The container can shrink a frame before the observer enables wrapping. */
  :is(.stage,.native-stage):not([data-short-picture]) .player-strip[data-compact] > .osd-title { order: 1; flex: 1 0 100%; }
  :is(.stage,.native-stage):not([data-short-picture]) .player-strip[data-compact] > .osd-title + button { margin-inline-start: auto; }
  :is(.stage,.native-stage):not([data-short-picture]) .player-strip[data-compact] > button + .player-tools { margin-inline-start: 0; }
}
.osd-title h1, .osd-title bdi {
  min-width: 0; max-width: 100%; margin: 0; padding: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.osd-title h1 { font-weight: 700; font-size: clamp(17px, 2.65cqi, 28px); color: #fff; }
.osd-title bdi { font-size: clamp(14px, 2cqi, 20px); font-weight: 600; color: #ffffffcf; }
.player-strip .osd-title h1 { font-size: clamp(16px, 2cqi, 22px); }
.player-strip .osd-title bdi { font-size: clamp(13px, 1.6cqi, 18px); }

.controls:has(.timeline-heatmap:not(:empty)) .osd-title { bottom: calc(100% + 22px); }
[data-short-picture] .controls .osd-title { bottom: 100%; gap: 1px; inset-inline-end: 14px; }
:is([data-short-picture], [data-compact]) .osd-title h1 { font-size: 15px; }
:is([data-short-picture], [data-compact]) .osd-title bdi { font-size: 13px; }
[data-minimal-picture] .controls .osd-title,
:is(.stage,.native-stage):has(${seeking}) > .skip-media-segment,
${adjusting} .controls > .osd-title { visibility: hidden; }
/* Keep the active slider and preview above the readout without moving its scroll position. */
${adjusting} > .player-diagnostics:not([data-docked]) { z-index: 0; }
@container transport (width < 380px) {
  .timeline-row { gap: 8px; }
}
.transport-row > button, .transport-row .panel-button { color: #fff; }
.transport-spacer { flex: 1 1 0; min-width: 0; }
.player-strip.native-header .panel-button, .transport-row > button, .transport-row .mm-vol-group > button,
.transport-row .panel-button, .transport-row .choice-trigger {
  border: 2px solid transparent; border-radius: 999px; background: ${osdControl} padding-box;
  color: #fff; box-sizing: border-box;
}
.transport-row > .transport-lock { background-color: #0a0a0ad9; }
.transport-row > button.choice-trigger {
  width: auto; min-width: 56px; padding-inline: 8px; font-size: 15px; font-weight: 650;
  font-variant-numeric: tabular-nums; justify-content: center;
}
.player-rate {
  position: fixed; inset: auto; margin: 0; padding: 7px; border: 1px solid #ffffff20; border-radius: 16px;
  box-sizing: border-box; background: #141416fa; color: #f5f5f7; box-shadow: 0 12px 32px #0006; outline: none;
  max-width: none; max-height: none; pointer-events: auto; text-align: start; font: 500 15px/1.35 system-ui,sans-serif;
}
.player-rate[open] { display: flex; flex-direction: column; }
.player-rate::backdrop { background: transparent; }
.player-rate[data-sheet]::backdrop { background: #0006; }
.player-rate [role=listbox] {
  position: relative; overflow-y: auto; scrollbar-width: thin; scrollbar-color: #ffffff40 transparent;
  overscroll-behavior: contain; flex: 1 1 auto; min-height: 0;
}
.player-rate .rate-heading { display: none; }
.player-rate[data-sheet] .rate-heading { display: flex; align-items: center; gap: 6px; height: 44px; font-weight: 650; }
.player-rate button {
  display: flex; flex: none; align-items: center; justify-content: space-between;
  width: 100%; padding: 0 12px; height: 44px; min-height: 44px; border-radius: 9px;
  border: none; outline: none; font: inherit; font-variant-numeric: tabular-nums; color: inherit; background: transparent;
}
.player-rate button svg { width: 18px; height: 18px; }
.player-rate .rate-heading button { min-width: 44px; min-height: 44px; width: 44px; height: 44px; padding: 0; justify-content: center; }
.player-rate:dir(rtl) .rate-heading svg { transform: scaleX(-1); }
.player-rate button[aria-selected=true] { background: #ffffff15; font-weight: 650; }
@media (hover: hover) { .player-rate button:hover { background: #ffffff25; } }
.player-rate button:enabled:is(:focus-visible,[data-gamepad] :focus) {
  outline: 2px solid transparent; outline-offset: -2px; background: #fff; color: #101013; box-shadow: none;
}
@media (forced-colors: active) { .player-rate button:enabled:focus-visible { outline-color: Highlight; } }
:is(.player-strip.native-header,.transport-row) :is(.panel-button,.choice-trigger,button):is(:active, :focus-visible, [aria-expanded=true]):not([role=option]) {
  background-color: rgb(68 68 74 / 88%);
}
@media (hover: hover) {
  :is(.player-strip.native-header,.transport-row) :is(.panel-button,.choice-trigger,button):hover:not([role=option]) {
    background-color: rgb(68 68 74 / 88%);
  }
}
.transport-row :is(.mm-vol-group > button, .transport-skip):active { background-color: #626269; }
.mm-vol-group { position: relative; display: inline-flex; flex: none; }
.mm-vol-group > button { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; }
.mm-vol-wrap {
  position: absolute; z-index: 3; bottom: calc(100% + 6px); left: 50%; transform: translateX(-50%);
  box-sizing: border-box; width: max-content; min-width: 50px;
  display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 9px 2px 12px;
  background: color-mix(in srgb, var(--mm-surface-modal) 96%, transparent); color: var(--mm-ink); border: 1px solid var(--mm-hairline); border-radius: 14px;
  box-shadow: 0 8px 24px #0006; opacity: 0; pointer-events: none; visibility: hidden;
}
/* Bridge the gap over the timeline so moving up from the speaker never starts a seek. */
.mm-vol-wrap::after { content: ''; position: absolute; inset: 100% 0 -8px; }
.mm-vol-group:is([data-volume-open], :has(:focus-visible, .level-volume:active)) .mm-vol-wrap { opacity: 1; visibility: visible; pointer-events: auto; }
:where(html:not([data-reduced-motion]),:host) .mm-vol-wrap { transition: opacity 120ms ease-out; }
.mm-vol-pct {
  flex: none; min-width: 3ch; width: max-content; white-space: nowrap; text-align: center;
  font-size: 14px; font-weight: 550; line-height: 1.3; font-variant-numeric: tabular-nums;
}
.level-volume {
  writing-mode: vertical-lr; direction: rtl; width: 44px; height: clamp(64px, min(16dvh, 34cqh), 108px);
  margin: 0; padding: 0; cursor: pointer; touch-action: none;
  appearance: none; -webkit-appearance: none; background: transparent; accent-color: var(--mm-ink);
}
.level-volume::-webkit-slider-runnable-track {
  width: 4px; border-radius: 999px;
  background: linear-gradient(to top, var(--mm-ink) var(--range-pct), var(--mm-outline-subtle) var(--range-pct));
}
.level-volume::-webkit-slider-thumb {
  appearance: none; -webkit-appearance: none; width: 14px; height: 14px; margin-left: -5px;
  border-radius: 50%; background: var(--mm-ink); border: 0;
}
.level-volume::-moz-range-track { width: 4px; border-radius: 999px; background: var(--mm-outline-subtle); }
.level-volume::-moz-range-progress { width: 4px; border-radius: 999px; background: var(--mm-ink); }
.level-volume::-moz-range-thumb { width: 14px; height: 14px; border-radius: 50%; background: var(--mm-ink); border: 0; }
@container transport (width < 820px) {
  .transport-row { gap: 0; }
}
@container transport (width < 536px) {
  .transport-row .choice-trigger { font-size: 14px; padding-inline: 2px; min-width: 44px; justify-content: center; }
}
@container transport (width < 366px) {
  .transport-row .choice-trigger { padding-inline: 5px; }
}
@container transport (width < 320px) {
  .transport-row .transport-skip { display: none; }
}
@container transport (320px <= width < 368px) {
  .transport-row:has(.picture-in-picture):has(.next-episode,.next-chapter) .mm-vol-group { display: none; }
}
@container transport (width < 275px) {
  .transport-row:has(.picture-in-picture) .mm-vol-group { display: none; }
}
@container transport (width < 227px) {
  .transport-row { flex-wrap: wrap; }
  .transport-spacer { display: none; }
}
.timeline-scrubber { position: relative; flex: 1 1 0; min-width: 44px; height: 44px; display: grid; align-items: center; }
.timeline-scrubber input { position: absolute; inset: 0; margin: 0; width: 100%; height: 100%; z-index: 1; cursor: pointer;
  opacity: 0; appearance: none; touch-action: none; -webkit-tap-highlight-color: transparent; }
.timeline-band { display: grid; position: relative; height: 36px; align-items: center; pointer-events: none; }
.timeline-heatmap {
  position: absolute; inset: auto 0 calc(50% + 3px); height: clamp(16px, 4cqi, 36px);
  color: #fff; pointer-events: none; opacity: .76;
}
.timeline-heatmap:empty { display: none; }
.timeline-heatmap svg { width: 100%; height: 100%; }
.timeline-scrubber:is(:hover, :focus-within, [data-dragging]) .timeline-heatmap { opacity: 1; }
.timeline-heatmap:dir(rtl) { transform: scaleX(-1); }
.timeline-rail:dir(rtl) { --timeline-direction: to left; }
.timeline-rail { height: 8px; border-radius: 4px; background: #ffffff55; transform: scaleY(.5); overflow: hidden; }
.timeline-rail::before { content: ''; display: block; height: 100%; background: #fff; transform-origin: left center; transform: scaleX(var(--ratio)); }
.timeline-rail:dir(rtl)::before { transform-origin: right center; }
.timeline-handle { position: absolute; inset-inline-start: clamp(0px, calc(var(--percent) - 7px), calc(100% - 14px));
  top: 11px; height: 14px; width: 14px; background: #fff; border-radius: 50%; transform: scale(.65); box-shadow: 0 1px 5px #0005; }
.timeline-scrubber:has(input:focus-visible:not([data-pointer-focus])) .timeline-handle {
  box-shadow: 0 0 0 2px #151517, 0 0 0 4px #fff;
}
.timeline-scrubber:not([data-disabled]):is(:hover, :focus-within, [data-dragging]) .timeline-rail { transform: scaleY(1); }
.timeline-scrubber:not([data-disabled]):is(:hover, :focus-within, [data-dragging]) .timeline-handle { transform: scale(1); }
.timeline-scrubber[data-disabled] .timeline-band { visibility: hidden; }
.timeline-scrubber input:disabled { cursor: default; }
.timeline-row > .time, .seek-preview .time { white-space: nowrap; font-variant-numeric: tabular-nums; }
:where(html:not([data-reduced-motion]),:host) .timeline-rail, :where(html:not([data-reduced-motion]),:host) .timeline-handle { transition: transform 140ms ease-out; }
@media (forced-colors: active) {
  .timeline-rail { background: GrayText; forced-color-adjust: none; }
  .timeline-rail::before, .timeline-handle { background: Highlight; forced-color-adjust: none; }
}
@media (max-width: 760px) { .controls { --edge-gap: 4px; } .transport-row { gap: 0; } }
.player-tools { margin-inline-start: auto; display: flex; flex: none; align-items: center; gap: 2px; }
.player-strip.native-header[data-compact] { --strip-control-gap: 2px; }
.player-strip[data-compact] .player-tools { gap: 0; }
.player-strip[data-compact] .panel-button svg { width: 19px; height: 19px; }
.transport-menus { display: flex; align-items: center; flex: none; gap: 4px; }
@container transport (width < 820px) { .transport-menus { gap: 0; } }
@container transport (width < 452px) { .transport-menus { display: none; } }

:is(.player-strip.native-header,.transport-row) .panel-button:enabled[aria-expanded=true],
:is(.player-strip.native-header,.transport-row) :is(.panel-button,.choice-trigger,button):enabled:focus-visible:not([role=option]),
.timeline-row > button.time:focus-visible, .locked-actions button:focus-visible {
  outline: 2px solid transparent; outline-offset: -2px; color: #0a0a0a; background-color: white; text-shadow: none;
}
.timeline-row > button.time:focus-visible { border-radius: 12px; justify-content: center; }
.timeline-row > button.time:focus-visible .time-duration { color: inherit; }
.transport-row > .transport-skip svg { width: 30px; height: 30px; }
.transport-row > .transport-play svg { width: 27px; height: 27px; }
.transport-row > .transport-lock svg, .locked-actions svg { width: 20px; height: 20px; }
`;
