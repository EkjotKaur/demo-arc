import { escapeHtml } from "./project.ts";

export function editorPage(name: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DemoArc · ${escapeHtml(name)}</title>
<link rel="icon" href="data:,">
<style>
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { height: 100%; margin: 0; }
body { display: grid; grid-template-rows: 72px minmax(0, 1fr) auto; background: #101117; color: #eeeef5;
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
button, select, input, textarea { font: inherit; }
button { cursor: pointer; border: 1px solid #393b4a; color: #ededf6; background: #242632; border-radius: 8px; padding: 8px 14px; }
button:hover { background: #303343; border-color: #77718d; }
button:disabled { cursor: default; opacity: .4; }
button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible { outline: 2px solid #a69bff; outline-offset: 3px; }
.primary { background: #aa99ff; border-color: #aa99ff; color: #1c1434; font-weight: 700; }
.primary:hover { background: #c1b6ff; }
.quiet { background: transparent; }
header { display: flex; align-items: center; gap: 20px; padding: 12px 24px; border-bottom: 1px solid #292b37; }
.brand { font-weight: 800; font-size: 21px; letter-spacing: -.8px; }
.brand span { color: #b7aaff; }
.name { font-size: 12px; color: #a7a9bc; max-width: 32vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.spacer { flex: 1; }
.pill { color: #c9c1ef; background: #2a263d; border: 1px solid #48405f; padding: 3px 9px; border-radius: 20px; font-size: 11px; }
.status { color: #aaaebe; font-size: 12px; }
main { display: grid; grid-template-columns: minmax(0, 1fr) 336px; min-height: 0; }
.stage { display: grid; grid-template-rows: auto minmax(100px, 1fr) auto; min-height: 0; padding: 20px 24px 16px; gap: 14px; }
.stage-heading { display: flex; align-items: center; gap: 12px; }
.stage-heading h1 { font-size: 13px; font-weight: 500; margin: 0; color: #adafc1; }
.viewport { position: relative; overflow: hidden; background: #08090d; border: 1px solid #2c2e3b; border-radius: 12px; }
.viewport iframe { position: absolute; left: 50%; top: 50%; border: 0; transform-origin: center; background: #000; pointer-events: none; }
.loading { position: absolute; inset: 0; z-index: 4; display: flex; align-items: center; justify-content: center;
  gap: 12px; background: #101117d9; color: #d7d1ef; backdrop-filter: blur(5px); }
.spinner { width: 20px; height: 20px; border: 2px solid #454052; border-top-color: #bcafff; border-radius: 50%; animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.transport { display: flex; align-items: center; gap: 14px; min-height: 36px; }
.time { font-variant-numeric: tabular-nums; color: #c5c6d4; font-size: 12px; }
aside { overflow-y: auto; border-left: 1px solid #292b37; background: #191b24; padding: 20px; }
aside h2 { font-size: 11px; text-transform: uppercase; letter-spacing: .12em; color: #a29bb8; margin: 22px 0 12px; }
aside h2:first-child { margin-top: 0; }
.card { padding: 14px; border: 1px solid #343543; border-radius: 10px; background: #20222d; margin-bottom: 12px; }
.card p { margin: 4px 0; }
.card strong { font-size: 13px; }
.field { display: grid; gap: 5px; margin-bottom: 12px; font-size: 12px; color: #c0c1d1; }
.field select, .field input, textarea { min-width: 0; width: 100%; padding: 8px 9px; color: #eeedf6;
  border: 1px solid #3c3e4e; border-radius: 7px; background: #10121a; }
.field input[type="color"] { height: 36px; padding: 4px; }
.field input[type="checkbox"] { width: auto; }
.check { display: flex; align-items: center; gap: 9px; margin: 10px 0 14px; font-size: 13px; }
input[type="checkbox"] { accent-color: #b5a6ff; }
textarea { resize: vertical; min-height: 90px; font-size: 14px; line-height: 1.6; }
.pair { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.hint { color: #9699ad; font-size: 12px; margin: 8px 0; }
.note { background: #302a1f; border: 1px solid #594b32; color: #dfc99e; border-radius: 8px; padding: 10px; font-size: 12px; white-space: pre-line; }
.wide { width: 100%; margin-bottom: 8px; }
.error { color: #ffabae !important; white-space: pre-line; }
.timeline { background: #171922; border-top: 1px solid #2a2c39; padding: 14px 24px 20px; user-select: none; }
.timeline-head { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
.timeline-head strong { font-size: 12px; font-weight: 500; color: #c5c6d6; }
.tracks { position: relative; min-width: 100%; cursor: crosshair; touch-action: none; }
.timeline-body { display: flex; }
.lane-labels { flex: none; width: 78px; padding-top: 18px; }
.lane-labels span { display: block; height: 34px; margin-top: 7px; padding-right: 14px; line-height: 34px; text-align: right; color: #a7a9bf; font-size: 11px; }
.track-scroll { flex: 1; min-width: 0; overflow-x: auto; overflow-y: hidden; padding: 0 14px 8px; }
.zoom { display: flex; align-items: center; gap: 6px; }
.zoom button { padding: 3px 10px; font-size: 12px; }
.zoom span { min-width: 34px; text-align: center; color: #aaaebe; font-size: 12px; }
.ruler { position: relative; height: 18px; color: #7e839b; font-size: 10px; }
.ruler span { position: absolute; transform: translateX(-50%); }
.lane { position: relative; height: 34px; margin-top: 7px; background: #21232f; border-radius: 6px; }
.block { position: absolute; top: 3px; bottom: 3px; padding: 4px 7px; border-radius: 4px; border: 1px solid #ffffff24;
  overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 10px; cursor: pointer; min-width: 3px; }
.block.effect { background: #425f9f; }
.block.off { background: #393d4d; opacity: .6; }
.block.caption { background: #665594; }
.block.audio { background: #305f57; }
.block.selected { outline: 2px solid #ded5ff; outline-offset: 1px; }
.editing .block:not(.audio) { cursor: grab; }
.handle { position: absolute; top: 0; bottom: 0; width: 6px; background: #ffffff33; cursor: ew-resize; }
.handle.start { left: 0; } .handle.end { right: 0; }
.playhead { position: absolute; top: 0; bottom: 0; width: 2px; background: #ede5ff; pointer-events: none; z-index: 2; }
.playhead::before { content: ""; position: absolute; top: 0; left: -3px; width: 8px; height: 8px; background: #ede5ff; border-radius: 2px; }
.toast { min-height: 18px; font-size: 12px; }
details { margin-top: 20px; } summary { cursor: pointer; color: #999db5; font-size: 12px; }
@media (max-width: 850px) { main { grid-template-columns: minmax(0,1fr) 280px; } header { gap: 9px; padding: 10px; } .name { max-width: 120px; } .stage { padding: 12px; } }
</style>
</head>
<body>
<header>
  <div class="brand">Demo<span>Arc</span></div>
  <span class="name">${escapeHtml(name)}</span>
  <span class="spacer"></span>
  <span class="status" id="save-status" role="status">Saved preview</span>
  <button class="quiet" id="cancel" hidden>Discard</button>
  <button class="primary" id="edit" disabled>Edit video</button>
  <button class="primary" id="apply" hidden>Apply changes</button>
  <button id="export" disabled>Export MP4</button>
</header>
<main>
  <section class="stage">
    <div class="stage-heading"><h1>YOUR DEMO</h1><span class="pill" id="mode">Preview</span><span class="spacer"></span><span class="hint" id="stage-hint">Review before editing</span></div>
    <div class="viewport" id="viewport"><div class="loading" id="loading" role="status"><span class="spinner"></span><span id="loading-label">Loading video...</span></div></div>
    <div class="transport"><button id="play" disabled>Play</button><span class="time" id="time">0:00 / 0:00</span><span class="spacer"></span><span class="hint">Space to play / pause</span></div>
    <div class="toast error" id="message" role="alert"></div>
  </section>
  <aside id="panel"></aside>
</main>
<section class="timeline">
  <div class="timeline-head"><strong>Timeline</strong><span class="hint" id="timeline-hint">Click a block to inspect</span><span class="spacer"></span><span class="status" id="export-status" role="status"></span>
    <div class="zoom" role="group" aria-label="Timeline zoom"><button id="zoom-out" aria-label="Zoom out timeline">−</button><span id="zoom-level">1×</span><button id="zoom-in" aria-label="Zoom in timeline">+</button><button id="zoom-fit">Fit</button></div></div>
  <div class="timeline-body">
    <div class="lane-labels" aria-hidden="true"><span>Effects</span><span>Captions</span><span>Voice</span></div>
    <div class="track-scroll" id="track-scroll"><div class="tracks" id="tracks"></div></div>
  </div>
</section>
<script type="module" src="/app.js"></script>
</body>
</html>`;
}
