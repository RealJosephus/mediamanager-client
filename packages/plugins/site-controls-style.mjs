export const skin = `
:host { all: initial; position: absolute !important; inset: 0 !important; display: block !important;
  z-index: 2147483600 !important; pointer-events: none; direction: inherit; color-scheme: dark; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.stage { position: absolute; inset: 0; overflow: hidden; color: #e5e5ea; font: 500 15px/1.35 system-ui,sans-serif;
  font-variant-numeric: tabular-nums; isolation: isolate; container: player / size; }
.stage, button { user-select: none; -webkit-user-select: none; -webkit-tap-highlight-color: transparent; }
.surface, .shade, .controls, .cover { position: absolute; inset: 0; }
.surface { pointer-events: auto; touch-action: none; -webkit-touch-callout: none; }
.shade { background: black; opacity: 0; }
.controls { display: flex; flex-direction: column; justify-content: space-between;
  padding: max(4px, env(safe-area-inset-top)) max(8px, env(safe-area-inset-right))
    max(4px, env(safe-area-inset-bottom)) max(8px, env(safe-area-inset-left));
  background: linear-gradient(to bottom,#0a0a0ad9,transparent min(96px,40%)),
              linear-gradient(to top,#0a0a0ad9,transparent min(140px,50%)); }
@media (prefers-reduced-motion:no-preference) {
  .controls { transition: opacity 120ms ease-out; }
  .stage[data-idle] .controls { transition: opacity 500ms ease; }
  aside { animation: reveal 180ms ease-out; }
  @keyframes reveal { from { opacity: 0; transform: translateY(4px); } }
}
.stage[data-idle] { cursor: none; }
.stage[data-idle] .controls { opacity: 0; }
.stage[data-idle] .controls * { pointer-events: none; }
.stage[data-locked] .bottom, .stage[data-locked] .top > :not(.lock) { display:none; }
.stage[data-locked] .controls { background: none; }
button, .timeline, .opacity { pointer-events: auto; touch-action: manipulation; cursor: pointer; }
button { min-width: 44px; min-height: 44px; padding: 8px; border: 0; border-radius: 22px; background: transparent;
  color: inherit; font: inherit; display: inline-flex; gap: 8px; align-items: center; justify-content: center; }
button:focus-visible, [role=slider]:focus-visible { outline: 2px solid white; outline-offset: -2px; }
button:disabled { opacity: .6; cursor: default; }
button:hover, button:focus-visible, button[aria-pressed=true] { background: #ffffff28; }
button svg { width: 23px; height: 23px; flex: none; }
.top, .row, .heading, .opacity { display: flex; gap: 4px; align-items: center; }
.controls button { color: white; background: #12121687 padding-box; border: 2px solid transparent; }
.controls button:hover, .controls button:focus-visible { background: #39393fc9 padding-box; }
.controls .lock { position: absolute; inset-inline-start: 10px; bottom: calc(132px + env(safe-area-inset-bottom)); }
.stage[data-locked] .lock { bottom: max(16px, env(safe-area-inset-bottom)); padding-inline: 14px; backdrop-filter: blur(14px); }
.speed { padding-inline: 14px; font-weight: 650; }
.volume-group { position: relative; display: flex; }
.volume-column { position: absolute; bottom: calc(100% + 6px); background: #141416f5; color: white; padding: 10px 0;
  pointer-events: auto; border-radius: 14px; display: flex; flex-direction: column; align-items: center;
  font-size: 14px; visibility: hidden; box-shadow: 0 5px 16px #0005; }
.volume-column::after { content: ''; position: absolute; inset: 100% 0 -8px; }
.volume-column input { width: 44px; height: 100px; writing-mode: vertical-lr; direction: rtl; accent-color: white;
  margin: 8px 0 0; cursor: pointer; touch-action: none; }
.volume-group:hover .volume-column, .volume-group:has(:focus-visible) .volume-column { visibility: visible; }
.row::after { content: ''; margin-inline-end: auto; order: -1; }
.row .play, .row .volume-group { order: -2; }
.bottom { min-width: 0; }
.timeline-line { display: flex; align-items: center; }
.clock { direction: ltr; padding: 0 6px; white-space: nowrap; text-shadow: 0 1px 3px #000; }
.timeline { position: relative; flex: 1; min-width: 0; height: 44px; touch-action: none; margin-inline: 10px; }
.heatmap { position: absolute; inset: auto 0 25px; height: clamp(14px, 4cqw, 36px); pointer-events: none; opacity: .8; }
.heatmap:dir(rtl) { transform: scaleX(-1); }
.heatmap svg, .heatmap canvas { position: absolute; top: 0; width: 100%; height: 100%; }
.heatmap path { fill: #ffffff3d; stroke: white; stroke-width: 1.15; vector-effect: non-scaling-stroke; }
.playback-flash { position: absolute; inset: 0; margin: auto; width: clamp(44px, 11cqw, 100px); height: clamp(44px, 11cqw, 100px);
  display: grid; place-items: center; border-radius: 50%; pointer-events: none; color: white; background: #0009;
  animation: flash 480ms ease-out both; }
.playback-flash svg { width: 65%; height: 65%; }
@keyframes flash { 0%,28% { opacity: 1; } to { opacity: 0; } }
@media (prefers-reduced-motion:no-preference) {
  .playback-flash { animation-name: flash, grow; }
  @keyframes grow { from { transform: scale(.82); } to { transform: scale(1.16); } }
}
.track { position: absolute; inset: 20px 0; border-radius: 4px; background: #ffffff47; }
.filled, .cached { position: absolute; inset-block: 0; inset-inline-start: 0; border-radius: inherit; background: #ffffff4d; }
.filled { background: #e5e5ea; }
.filled::after { content: ''; width: 14px; height: 14px; top: -5px; background: #fff; position: absolute;
  inset-inline-end: -7px; border-radius: 50%; }
.timeline:focus-visible .filled::after, .timeline:hover .filled::after { transform: scale(1.25); }
.tip, .hint { position: absolute; white-space: nowrap; background:#0a0a0ad9; color:#e5e5ea; border-radius:12px;
  padding: 8px 14px; text-align:center; }
.tip { bottom: 40px; width: 102px; }
.hint { left: 50%; top: 43%; max-width: 88%; white-space: normal; transform: translate(-50%,-50%); }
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
.cover { pointer-events: auto; }
aside {
  position: absolute; width: min(calc(100% - 28px),var(--width,288px));
  max-height: min(368px,calc(100% - 72px - env(safe-area-inset-top) - env(safe-area-inset-bottom)));
  background: #141416f5; color: #f5f5f7; border: 1px solid #ffffff20; border-radius: 16px; padding: 6px;
  box-shadow: 0 12px 32px #0006; outline: none;
  -webkit-backdrop-filter:blur(20px); backdrop-filter:blur(20px); display:flex; flex-direction:column;
}
aside[data-menu=speed] { --width: 172px; }
aside[data-menu=quality] { --width: 248px; }
.heading { flex: none; font-size: 15px; font-weight: 600; padding: 6px 10px 10px; border-bottom: 1px solid #ffffff20; }
.items { overflow: auto; overscroll-behavior: contain; }
.items > button { border-radius: 12px; width: 100%; text-align: start; justify-content: start; padding-inline: 12px; }
.items button[aria-pressed=true] { color: #fff; }
.opacity { height:44px; padding:8px; flex-wrap:nowrap; }
.opacity input { flex:1; min-width: 48px; height: 44px; accent-color: white; }
@container player (width < 560px) {
  .stage .row, .top { gap: 0; }
  .clock { font-size: 13px; padding: 0 2px; }
  .theater, .volume-group { display: none; }
}
@container player (width < 358px) {
  .clock { font-size: 12px; }
  .duration, .speed { display: none; }
}
@container player (width < 280px) {
  .stage .controls button { min-width: 38px; padding-inline: 5px; }
}
`;
