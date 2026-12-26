// Create the HTML composition HyperFrames opens for review and export.
import { demoRange, escapeHtml, projectVariables, storyOverlays, type EditorProject } from "./project.ts";

export function compositionHtml(project: EditorProject) {
  const { width, height, durationMs } = project;
  const duration = durationMs / 1_000;
  const story = project.storyTimeline;
  const demo = demoRange(project);
  const demoStart = demo.start / 1_000;
  const demoDuration = (demo.end - demo.start) / 1_000;
  const overlays = storyOverlays(project);
  // Escape project data before embedding it in the generated HTML.
  const vars = escapeHtml(JSON.stringify(projectVariables(project)));
  const data = JSON.stringify(project).replace(/</gu, "\\u003c");
  return `<!doctype html>
<html lang="en" data-composition-variables="${vars}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${width}, height=${height}">
<title>DemoArc · Final review</title>
<style>
* { box-sizing: border-box; }
body { margin: 0; background: #08090d; }
#demo { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; font-family: Arial, sans-serif; }
#camera { position: absolute; inset: 0; transform-origin: 0 0; }
#screen { width: 100%; height: 100%; display: block; }
.zoom-marker { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
#cursor { position: absolute; top: 0; left: 0; opacity: 0; pointer-events: none; }
#cursor::after { content: ""; position: absolute; width: var(--cursor-size, ${height * 0.05}px); height: var(--cursor-size, ${height * 0.05}px);
  border-radius: 50%; transform: translate(-50%, -50%); }
#cursor[data-style="Original"] { visibility: hidden; }
#cursor[data-style="Neon"]::after { background: color-mix(in srgb, var(--cursor-color, #a3ff12) 35%, transparent);
  border: 3px solid var(--cursor-color, #a3ff12); box-shadow: 0 0 12px var(--cursor-color, #a3ff12); }
#cursor[data-style="Ring"]::after { border: 4px solid var(--cursor-color, white); box-shadow: 0 0 0 2px #111, 0 2px 8px #0008; }
.ripple { position: absolute; width: var(--cursor-size, ${height * 0.05}px); height: var(--cursor-size, ${height * 0.05}px);
  border: 4px solid var(--cursor-color, #a3ff12); border-radius: 50%; opacity: 0; pointer-events: none; }
.spotlight { position: absolute; border-radius: 50%; box-shadow: 0 0 0 ${width * 2}px #0009; opacity: 0; pointer-events: none; }
#captions { position: absolute; inset: 0; pointer-events: none; color: white; font-size: ${height * 0.042}px;
  font-weight: 600; line-height: 1.3; z-index: 3; visibility: hidden; }
.caption { position: absolute; left: 10%; right: 10%; bottom: 10%; text-align: center; }
.caption span { display: inline-block; opacity: 0; max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere;
  text-wrap: balance; text-shadow: 0 2px 6px #000, 0 0 3px #000; padding: 0.14em 0.4em; border-radius: 0.2em; }
#captions[data-position="Top"] .caption { top: 10%; bottom: auto; }
#captions[data-position="Middle"] .caption { top: 50%; bottom: auto; transform: translateY(-50%); }
#captions[data-style="Boxed"] span { background: #101218e8; text-shadow: none; }
#captions[data-style="Bold"] span { font-weight: 900; font-size: 1.15em; -webkit-text-stroke: 1px #111; }
#captions[data-style="Neon"] span { color: #b6ff63; background: #111e; text-shadow: none; }
#captions[data-style="Editorial"] span { font-family: Georgia, serif; font-style: italic; background: #111c; }
#captions[data-style="Contrast"] span { color: #101218; background: #fff; text-shadow: none; font-weight: 700; }
${story ? `.story-video { position: absolute; inset: 0; width: 100%; height: 100%;
  object-fit: contain; background: #08090d; z-index: 1; }
.story-overlays { position: absolute; inset: auto 8% 7%; display: grid; justify-items: center;
  gap: .3em; z-index: 2; pointer-events: none; color: white; font-size: ${height * 0.048}px; text-align: center; }
.story-overlay { white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; }
.story-overlay span:not(:empty) { display: inline-block; background: #101218e8; border-radius: .25em; padding: .2em .5em; }` : ""}
</style>
</head>
<body>
<main id="demo" data-composition-id="demo" data-start="0" data-duration="${duration}"
 data-width="${width}" data-height="${height}" data-no-timeline>
  <div id="camera">
    <video id="screen"${story ? ' class="clip"' : ""} src="assets/screen.mp4" data-start="${demoStart}" data-duration="${demoDuration}"
      data-track-index="0" data-volume="0" muted playsinline></video>
    <div id="cursor" aria-hidden="true"></div>
    ${project.cursor.filter((sample) => sample.click && sample.visible).map((sample, index) =>
    `<div id="ripple-${index}" class="ripple" style="left:${sample.x * width}px;top:${sample.y * height}px"></div>`).join("\n")}
  </div>
  ${project.zooms.filter((zoom) => zoom.kind === "Spotlight").map((zoom) =>
    `<div id="spotlight-${zoom.id}" class="spotlight" style="left:${zoom.crop[0] * width}px;top:${zoom.crop[1] * height}px;width:${zoom.crop[2] * width}px;height:${zoom.crop[3] * height}px"></div>`).join("\n")}
  <audio id="voiceover"${story ? ' class="clip"' : ""} src="assets/${escapeHtml(project.audioFile ?? "voiceover.wav")}" data-start="${project.audioStartMs / 1_000}"
    data-media-start="${project.audioTrimMs / 1_000}" data-duration="${project.audioDurationMs / 1_000}"
    data-track-index="1" data-volume="1"></audio>${story ? story.scenes.map((scene, index) => `
  <video id="story-video-${index + 1}" class="clip story-video" src="${escapeHtml(scene.video)}"
    data-start="${scene.startMs / 1_000}" data-duration="${scene.durationMs / 1_000}"
    data-track-index="0" data-volume="0" muted playsinline></video>
  <audio id="story-audio-${index + 1}" class="clip" src="${escapeHtml(scene.audio)}"
    data-start="${scene.startMs / 1_000}" data-duration="${scene.narrationDurationMs / 1_000}"
    data-track-index="1" data-volume="1"></audio>`).join("") : ""}
  ${project.zooms.map((zoom, index) => `<div id="zoom-${zoom.id}" class="clip zoom-marker"
    data-start="${zoom.startMs / 1_000}" data-duration="${(zoom.endMs - zoom.startMs) / 1_000}"
    data-track-index="2" data-label="Zoom ${index + 1}" title="Zoom ${index + 1}"></div>`).join("\n  ")}
  <div id="captions">
    ${project.captions.map((cue, index) => `<div id="caption-${index + 1}" class="clip caption"
      data-start="${cue.startMs / 1_000}" data-duration="${(cue.endMs - cue.startMs) / 1_000}"
      data-track-index="3"><span>${escapeHtml(cue.text)}</span></div>`).join("\n    ")}
  </div>${overlays.length ? `
  <div class="story-overlays">
    ${overlays.map((overlay, index) => `<div id="${overlay.id}" class="clip story-overlay"
      data-start="${overlay.startMs / 1_000}" data-duration="${overlay.durationMs / 1_000}"
      data-track-index="${index + 4}" data-label="${escapeHtml(overlay.label)}"><span>${escapeHtml(overlay.text)}</span></div>`).join("\n    ")}
  </div>` : ""}
</main>
<script type="module">
import { mount } from "./animation.js";
const project = ${data};
const defaults = { ...Object.fromEntries(${JSON.stringify(projectVariables(project)).replace(/</gu, "\\u003c")}.map(v => [v.id, v.default])),
  ...${JSON.stringify(project.settings ?? {}).replace(/</gu, "\\u003c")} };
const runtime = window.__hyperframes;
const mode = runtime ? "render" : "preview";
window.__hfAnime = [mount(project, { ...defaults, ...(runtime ? runtime.getVariables() : {}) }, mode)];
// Outside a HyperFrames render, the DemoArc editor drives playback and settings.
if (!runtime) window.__demoArc = {
  get timeline() { return window.__hfAnime[0]; },
  remount(values) {
    window.__hfAnime[0].revert();
    window.__hfAnime = [mount(project, { ...defaults, ...values }, mode)];
    return window.__hfAnime[0];
  },
};
</script>
</body>
</html>
`;
}
