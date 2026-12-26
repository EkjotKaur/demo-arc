import { demoRange, storyOverlays, type Caption, type EditorProject, type Settings, type Variable, type Zoom } from "./project.ts";
import type { Job } from "./editor-server.ts";

type State = { name: string; project: EditorProject; variables: Variable[]; values: Settings;
  export: Job; voice: Job; voiceDirty: boolean; exportFile: string };
type Timeline = { seek(ms: number): unknown };
type PreviewWindow = Window & { __demoArc?: { timeline: Timeline } };
type Selection = { kind: "effect" | "caption"; index: number } | undefined;
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: object = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const clock = (ms: number) => {
  const seconds = Math.max(0, ms) / 1_000;
  return `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, "0")}`;
};
async function api<T>(path: string, method = "GET", data?: unknown): Promise<T> {
  const response = await fetch(path, { method, headers: data === undefined ? undefined : { "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data) });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? `Request failed (HTTP ${response.status})`);
  return body as T;
}

const panel = byId<HTMLElement>("panel");
const viewport = byId<HTMLElement>("viewport");
const tracks = byId<HTMLElement>("tracks");
const trackScroll = byId<HTMLElement>("track-scroll");
const zoomOut = byId<HTMLButtonElement>("zoom-out");
const zoomIn = byId<HTMLButtonElement>("zoom-in");
const MAX_ZOOM = 32;
let zoom = 1;
const playButton = byId<HTMLButtonElement>("play");
const editButton = byId<HTMLButtonElement>("edit");
const applyButton = byId<HTMLButtonElement>("apply");
const cancelButton = byId<HTMLButtonElement>("cancel");
const exportButton = byId<HTMLButtonElement>("export");
const status = byId<HTMLElement>("save-status");
const message = byId<HTMLElement>("message");
let saved: State;
let draft: EditorProject;
let values: Settings;
let editing = false;
let dirty = false;
let busy = false;
let selection: Selection;
let frame: HTMLIFrameElement | undefined;
type PreviewClip = { start: number; end: number; video: HTMLVideoElement; audio: HTMLAudioElement;
  audioStart: number; audioTrim: number; audioDuration: number };
let clips: PreviewClip[] = [];
let active: PreviewClip | undefined;
let overlays: { node: HTMLElement; startMs: number; endMs: number }[] = [];
let timeline: Timeline | undefined;
let current = 0;
let playing = false;
let frameMs = NaN;
let playhead: HTMLElement | undefined;
let animationFrame = 0;
let lastDrawn = NaN;
let bufferingTimer: ReturnType<typeof setTimeout> | undefined;

function loading(text?: string) {
  byId("loading").hidden = !text;
  byId("loading-label").textContent = text ?? "";
  viewport.setAttribute("aria-busy", String(!!text));
}
function controls() {
  editButton.hidden = editing;
  cancelButton.hidden = !editing;
  applyButton.hidden = !editing;
  editButton.disabled = busy || !timeline;
  cancelButton.disabled = busy;
  applyButton.disabled = busy || !dirty;
  exportButton.disabled = busy || editing || !timeline;
  playButton.disabled = busy || !timeline;
  byId("mode").textContent = editing ? "Edit draft" : "Preview";
  byId("stage-hint").textContent = editing ? "Saved preview - apply to see your edits" : "Your latest saved version";
  byId("timeline-hint").textContent = editing ? "Drag blocks to move, edges to resize. Or enter exact times." : "Select a caption or effect to inspect or edit";
  document.body.classList.toggle("editing", editing);
  status.textContent = busy ? "Working..." : dirty ? "Unapplied changes" : "Saved preview";
}
function markDirty() {
  dirty = true;
  controls();
}
function resetDraft() {
  draft = structuredClone(saved.project);
  values = { ...saved.values };
  dirty = false;
}
function pause() {
  cancelAnimationFrame(animationFrame);
  // Stop on the frame being shown, which can differ from the playback clock.
  if (playing && Number.isFinite(frameMs)) { current = Math.min(frameMs, saved.project.durationMs); draw(); }
  playing = false;
  active?.video.pause();
  active?.audio.pause();
  playButton.textContent = "Play";
}
function draw(overlayMs = current) {
  if (timeline && overlayMs !== lastDrawn) { timeline.seek(overlayMs); lastDrawn = overlayMs; }
  for (const { node, startMs, endMs } of overlays) node.hidden = current < startMs || current >= endMs;
  if (playhead) playhead.style.left = `${current / saved.project.durationMs * 100}%`;
  if (zoom > 1) {
    // Keep the playhead in view when the timeline is zoomed.
    const x = current / saved.project.durationMs * tracks.offsetWidth;
    if (x < trackScroll.scrollLeft || x > trackScroll.scrollLeft + trackScroll.clientWidth - 24) {
      trackScroll.scrollLeft = x - trackScroll.clientWidth * 0.15;
    }
  }
  byId("time").textContent = `${clock(current)} / ${clock(saved.project.durationMs)}`;
}
function playbackFailed(clip: PreviewClip, reason: string) {
  if (active !== clip || !playing) return;
  pause();
  clearTimeout(bufferingTimer);
  loading();
  message.textContent = `Playback failed: ${reason}`;
}
function syncMedia(force: boolean) {
  const clip = clips.find(({ start, end }) => current >= start && current < end) ?? clips.at(-1);
  if (!clip) return;
  const { video, audio } = clip;
  const changed = active !== clip;
  if (changed) {
    active?.video.pause();
    active?.audio.pause();
    clearTimeout(bufferingTimer);
    if (!busy) loading();
    for (const other of clips) {
      if (other.video.id !== "screen") other.video.hidden = other !== clip;
    }
    active = clip;
    frameMs = NaN;
  }
  const playMedia = (media: HTMLMediaElement) => {
    if (playing && media.paused) void media.play().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") return;
      playbackFailed(clip, error instanceof Error ? error.message : String(error));
    });
  };
  force ||= changed;
  const time = Math.min(current - clip.start, clip.end - clip.start) / 1_000;
  if (force || Math.abs(video.currentTime - time) > 0.25) video.currentTime = time;
  if (force) playMedia(video);
  const local = current - clip.audioStart;
  if (local < 0 || local >= clip.audioDuration) {
    audio.pause();
    return;
  }
  const audioTime = (clip.audioTrim + local) / 1_000;
  if (force || Math.abs(audio.currentTime - audioTime) > 0.25) audio.currentTime = audioTime;
  if (force || !audio.ended) playMedia(audio);
}
function seek(ms: number) {
  current = Math.max(0, Math.min(saved.project.durationMs, ms));
  frameMs = NaN;
  syncMedia(true);
  draw();
}
function tick() {
  if (!playing || !active) return;
  // Follow the video's own clock so overlays stay with it even when decoding lags.
  current = active.video.ended ? active.end : Math.min(active.end, active.start + active.video.currentTime * 1_000);
  if (current >= saved.project.durationMs) { frameMs = NaN; pause(); }
  else { syncMedia(false); animationFrame = requestAnimationFrame(tick); }
  // Variable-rate recordings hold or present frames off the playback clock; match the frame on screen.
  draw(Number.isFinite(frameMs) && playing ? Math.min(frameMs, saved.project.durationMs) : current);
}
function play() {
  if (busy || !active || !timeline || playing) return;
  if (current >= saved.project.durationMs) current = 0;
  playing = true;
  frameMs = NaN;
  playButton.textContent = "Pause";
  syncMedia(true);
  animationFrame = requestAnimationFrame(tick);
}
playButton.addEventListener("click", () => playing ? pause() : play());
document.addEventListener("keydown", (event) => {
  if (event.target instanceof HTMLElement && (event.target.matches("input,textarea,select,button") || event.target.isContentEditable)) return;
  if (busy) return;
  if (event.code === "Space") { event.preventDefault(); if (playing) pause(); else play(); }
  if (event.code === "ArrowLeft" || event.code === "ArrowRight") seek(current + (event.code === "ArrowLeft" ? -1_000 : 1_000));
});
window.addEventListener("beforeunload", (event) => { if (dirty) event.preventDefault(); });

function scalePreview() {
  if (!frame) return;
  const scale = Math.min(viewport.clientWidth / saved.project.width, viewport.clientHeight / saved.project.height);
  frame.style.transform = `translate(-50%, -50%) scale(${scale})`;
}
new ResizeObserver(scalePreview).observe(viewport);
async function loadPreview() {
  pause();
  loading("Loading updated video...");
  clearTimeout(bufferingTimer);
  frame?.remove();
  timeline = undefined;
  active = undefined;
  clips = [];
  overlays = [];
  frame = el("iframe", { title: "Video preview", width: String(saved.project.width), height: String(saved.project.height) });
  const loaded = new Promise<void>((resolve) => frame!.addEventListener("load", () => resolve(), { once: true }));
  frame.src = `/project/index.html?revision=${saved.project.revision ?? 0}`;
  viewport.append(frame);
  scalePreview();
  await Promise.race([loaded, sleep(15_000).then(() => { throw new Error("Video preview timed out. Reload the page to retry."); })]);
  const win = frame.contentWindow as PreviewWindow;
  const deadline = Date.now() + 15_000;
  while (!win.__demoArc) {
    if (Date.now() > deadline) throw new Error("The preview could not initialize. Reload the editor.");
    await sleep(40);
  }
  timeline = win.__demoArc.timeline;
  lastDrawn = NaN;
  const doc = frame.contentDocument!;
  const project = saved.project;
  const demo = demoRange(project);
  const getClip = (videoId: string, audioId: string, start: number, end: number,
    audioStart: number, audioTrim: number, audioDuration: number): PreviewClip => ({
    start, end, audioStart, audioTrim, audioDuration,
    video: doc.querySelector<HTMLVideoElement>(`#${videoId}`)!,
    audio: doc.querySelector<HTMLAudioElement>(`#${audioId}`)!,
  });
  clips = [getClip("screen", "voiceover", demo.start, demo.end, project.audioStartMs, project.audioTrimMs, project.audioDurationMs),
    ...(project.storyTimeline?.scenes ?? []).map((scene, index) => getClip(`story-video-${index + 1}`,
      `story-audio-${index + 1}`, scene.startMs, scene.startMs + scene.durationMs, scene.startMs, 0, scene.narrationDurationMs))];
  clips.sort((left, right) => left.start - right.start);
  overlays = storyOverlays(project).map(({ id, startMs, durationMs }) =>
    ({ node: doc.getElementById(id)!, startMs, endMs: startMs + durationMs }));
  for (const clip of clips) {
    const { video } = clip;
    video.preload = "auto";
    clip.audio.preload = "auto";
    video.addEventListener("error", () => playbackFailed(clip, "The video could not load."));
    clip.audio.addEventListener("error", () => playbackFailed(clip, "The narration could not load."));
    const onFrame = (_now: number, metadata: { mediaTime: number }) => {
      if (!clips.includes(clip)) return;
      if (active === clip && !video.seeking) frameMs = clip.start + metadata.mediaTime * 1_000;
      video.requestVideoFrameCallback(onFrame);
    };
    if ("requestVideoFrameCallback" in video) video.requestVideoFrameCallback(onFrame);
    const showBuffering = () => {
      if (active !== clip) return;
      clearTimeout(bufferingTimer);
      bufferingTimer = setTimeout(() => { if (active === clip && !busy) loading("Loading video..."); }, 180);
    };
    video.addEventListener("waiting", showBuffering);
    video.addEventListener("seeking", showBuffering);
    for (const event of ["canplay", "seeked", "playing"]) video.addEventListener(event, () => {
      if (active !== clip) return;
      clearTimeout(bufferingTimer);
      if (!busy) loading();
    });
  }
  seek(current);
  while (active!.video.readyState < 2) {
    if (active!.video.error) throw new Error("The video could not load.");
    if (Date.now() > deadline) throw new Error("Video is taking too long to load. Reload the editor.");
    await sleep(40);
  }
}

const field = (label: string, input: HTMLElement) => el("label", { className: "field" }, label, input);
const hint = (text: string) => el("p", { className: "hint", textContent: text });
function button(text: string, action: () => void, className = "") {
  const node = el("button", { type: "button", textContent: text, className });
  node.addEventListener("click", action);
  return node;
}
function heading(text: string) { panel.append(el("h2", { textContent: text })); }
function numberField(label: string, value: number, min: number, max: number, step: number, change: (value: number) => void) {
  const input = el("input", { type: "number", value: String(Number(value.toFixed(3))), min: String(min), max: String(max), step: String(step) });
  input.addEventListener("change", () => {
    const value = input.valueAsNumber;
    if (!input.checkValidity() || !Number.isFinite(value)) { input.reportValidity(); return; }
    change(value);
    markDirty();
    renderTimeline();
  });
  return field(label, input);
}
function selectField(label: string, value: string, options: string[], change: (value: string) => void) {
  const select = el("select", {}, ...options.map((value) => el("option", { value, textContent: value })));
  select.value = value;
  select.addEventListener("change", () => { change(select.value); markDirty(); renderTimeline(); });
  return field(label, select);
}
function setting(variable: Variable) {
  if (variable.type === "boolean") {
    const input = el("input", { type: "checkbox", checked: values[variable.id] === true });
    input.addEventListener("change", () => { values[variable.id] = input.checked; markDirty(); });
    return el("label", { className: "check", title: variable.description }, input, variable.label);
  }
  if (variable.type === "number") return numberField(variable.label, Number(values[variable.id]), variable.min!, variable.max!,
    variable.step ?? 1, (value) => { values[variable.id] = value; });
  if (variable.type === "color") {
    const input = el("input", { type: "color", value: String(values[variable.id]) });
    input.addEventListener("input", () => { values[variable.id] = input.value; markDirty(); });
    return field(variable.label, input);
  }
  if (variable.type === "string") {
    const input = el("input", { type: "text", value: String(values[variable.id]) });
    input.addEventListener("input", () => { values[variable.id] = input.value; markDirty(); });
    return field(variable.label, input);
  }
  return selectField(variable.label, String(values[variable.id]), variable.options!.map((option) => option.value),
    (value) => { values[variable.id] = value; });
}
function timeFields(item: Caption | Zoom) {
  const { start, end } = demoRange(draft);
  const step = draft.storyTimeline ? 0.001 : 0.01;
  return el("div", { className: "pair" },
    numberField("Start (seconds)", item.startMs / 1_000, start / 1_000, end / 1_000, step,
      (value) => { item.startMs = Math.round(value * 1_000); if ("actionMs" in item) item.actionMs = Math.max(item.startMs, Math.min(item.endMs - 1, item.actionMs)); }),
    numberField("End (seconds)", item.endMs / 1_000, start / 1_000, end / 1_000, step,
      (value) => { item.endMs = Math.round(value * 1_000); if ("actionMs" in item) item.actionMs = Math.max(item.startMs, Math.min(item.endMs - 1, item.actionMs)); }));
}
function addEffect() {
  const sorted = [...draft.zooms].sort((a, b) => a.startMs - b.startMs);
  const demo = demoRange(draft);
  const start = Math.round(current);
  if (start < demo.start || start >= demo.end) { message.textContent = "Seek to the demo to add an effect."; return; }
  const previous = sorted.filter((effect) => effect.startMs <= start).at(-1);
  const from = Math.max(start, previous?.endMs ?? 0);
  const until = Math.min(demo.end, sorted.find((effect) => effect.startMs >= from)?.startMs ?? demo.end, from + 2_400);
  if (until - from < 600) { message.textContent = "Seek to an empty part of the effects lane (at least 0.6 seconds)."; return; }
  const id = Math.max(0, ...draft.zooms.map((effect) => effect.candidateId)) + 1;
  const effect: Zoom = { id, candidateId: id, startMs: from, endMs: until, actionMs: Math.round((from + until) / 2),
    scale: 1.5, focus: [{ t: Math.round((from + until) / 2), x: 0.5, y: 0.5 }],
    crop: [0.2, 0.2, 0.6, 0.6], kind: "Zoom", easing: "Smooth" };
  draft.zooms.push(effect);
  draft.zooms.sort((a, b) => a.startMs - b.startMs);
  values[`zoom${id}`] = true;
  selection = { kind: "effect", index: draft.zooms.indexOf(effect) };
  markDirty();
  renderPanel();
  renderTimeline();
}
function renderPanel() {
  panel.replaceChildren();
  if (!editing) {
    heading("Final review");
    panel.append(el("div", { className: "card" }, el("strong", { textContent: "Make the demo yours." }),
      hint("Preview your video, then enter Edit to adjust captions, effects and timing. Apply everything together.")),
    button("Edit video", beginEdit, "primary wide"));
    if (selection?.kind === "caption") {
      const cue = saved.project.captions[selection.index];
      if (cue) panel.append(el("div", { className: "card" }, el("strong", { textContent: `${clock(cue.startMs)} - ${clock(cue.endMs)}` }), el("p", { textContent: cue.text }),
        button("Edit caption", beginEdit, "wide")));
    }
    if (selection?.kind === "effect") {
      const effect = saved.project.zooms[selection.index];
      if (effect) panel.append(el("div", { className: "card" }, el("strong", { textContent: effect.kind ?? "Zoom" }),
        hint(`${clock(effect.startMs)} - ${clock(effect.endMs)}`), button("Edit effect", beginEdit, "wide")));
    }
    heading("Narration");
    panel.append(hint(saved.voiceDirty ? "Caption text or timing changed. The voice-over is out of date."
      : "Voice-over matches the last saved narration timeline."),
    button("Regenerate voice", () => { void regenerate(); }, "wide"),
    hint("Generates speech only for captions whose text or timing changed, using Amazon Polly (Tiffany), and keeps the rest of the narration. Sends that text to AWS and incurs AWS charges. Original recording stays unchanged."));
    (panel.querySelector("button:last-of-type") as HTMLButtonElement).disabled = busy || !saved.project.captions.length || !saved.voiceDirty;
    if (saved.voice.state === "failed") panel.append(el("p", { className: "note error", textContent: saved.voice.error }));
    if (saved.project.warnings.length) panel.append(el("details", {}, el("summary", { textContent: "Recording notes" }),
      ...saved.project.warnings.map((textContent) => el("p", { className: "hint", textContent }))));
    for (const node of panel.querySelectorAll<HTMLButtonElement>("button")) node.disabled ||= busy;
    return;
  }
  heading("Selected clip");
  if (!selection) panel.append(el("div", { className: "card" }, hint("Select a caption or effect on the timeline to edit it. Drag a clip to move it, or drag an edge to resize it.")));
  if (selection?.kind === "caption") {
    const cue = draft.captions[selection.index];
    if (cue) {
      const text = el("textarea", { value: cue.text, spellcheck: true, maxLength: 200, "aria-label": "Caption text" });
      text.setAttribute("aria-label", "Caption text");
      text.addEventListener("input", () => {
        cue.text = text.value;
        markDirty();
        const block = tracks.querySelector<HTMLElement>(`[data-kind="caption"][data-index="${selection!.index}"] .clip-label`);
        if (block) block.textContent = cue.text;
      });
      panel.append(field(`Caption ${selection.index + 1}`, text), timeFields(cue),
        hint("Text and timing changes need voice regeneration after Apply."));
    }
  }
  if (selection?.kind === "effect") {
    const effect = draft.zooms[selection.index];
    if (effect) {
      panel.append(selectField("Effect", effect.kind ?? "Zoom", ["Zoom", "Pan", "Spotlight", "Fade"], (value) => {
        effect.kind = value as Zoom["kind"]; renderPanel();
      }), timeFields(effect));
      const enabled = el("input", { type: "checkbox", checked: values[`zoom${effect.candidateId}`] !== false });
      enabled.addEventListener("change", () => { values[`zoom${effect.candidateId}`] = enabled.checked; markDirty(); renderTimeline(); });
      panel.append(el("label", { className: "check" }, enabled, "Include this effect"));
      if (effect.kind !== "Fade") {
        const crop = (strength: number, cx: number, cy: number) => {
          const size = 1 / strength;
          effect.crop = [Math.max(0, Math.min(1 - size, cx - size / 2)),
            Math.max(0, Math.min(1 - size, cy - size / 2)), size, size];
        };
        panel.append(effect.kind === "Spotlight"
          ? numberField("Spotlight size (%)", Math.round(effect.crop[2] * 100), 10, 100, 1,
            (value) => { crop(100 / value, effect.crop[0] + effect.crop[2] / 2, effect.crop[1] + effect.crop[3] / 2); })
          : numberField("Magnification", 1 / effect.crop[2], 1, 10, 0.1,
            (value) => { crop(value, effect.crop[0] + effect.crop[2] / 2, effect.crop[1] + effect.crop[3] / 2); }),
        el("div", { className: "pair" },
          numberField("Focus X (%)", Math.round((effect.crop[0] + effect.crop[2] / 2) * 100), 0, 100, 1,
            (value) => { crop(1 / effect.crop[2], value / 100, effect.crop[1] + effect.crop[3] / 2); }),
          numberField("Focus Y (%)", Math.round((effect.crop[1] + effect.crop[3] / 2) * 100), 0, 100, 1,
            (value) => { crop(1 / effect.crop[2], effect.crop[0] + effect.crop[2] / 2, value / 100); })));
      }
      panel.append(selectField("Easing", effect.easing ?? "Smooth", ["Smooth", "Linear", "Snappy"],
        (value) => { effect.easing = value as Zoom["easing"]; }),
      numberField("Transition (milliseconds)", effect.transitionMs ?? Math.min(450, Math.floor((effect.endMs - effect.startMs) / 3)),
        30, Math.floor((effect.endMs - effect.startMs) / 2), 1, (value) => { effect.transitionMs = value; }),
      button("Remove effect", () => {
        draft.zooms.splice(selection!.index, 1); delete values[`zoom${effect.candidateId}`];
        selection = undefined; markDirty(); renderPanel(); renderTimeline();
      }, "quiet wide"));
    }
  }
  heading("Effects");
  panel.append(button("+ Add effect at playhead", addEffect, "wide"));
  const group = (title: string, ids: string[]) => {
    const variables = saved.variables.filter((variable) => ids.includes(variable.id));
    if (variables.length) { heading(title); panel.append(...variables.map(setting)); }
  };
  group("Camera", ["zoomStyle"]);
  group("Cursor", ["cursorStyle", "cursorSize", "cursorColor", "clickRipple"]);
  if (!draft.cursor.some((sample) => sample.click)) panel.append(hint("This older project has no click markers. Ripple requires a newly prepared project."));
  group("Captions", ["captionsEnabled", "captionStyle", "captionPosition", "captionAnimation", "captionSize", "captionColor", "captionBackground"]);
  group("Story overlays", storyOverlays(draft).map(({ id }) => id));
  panel.append(hint("Draft only. Apply once to rebuild the preview; no processing happens while you edit."));
  if (busy) for (const node of panel.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement | HTMLTextAreaElement>("input,select,textarea,button")) node.disabled = true;
}

function beginEdit() {
  if (busy) return;
  pause();
  resetDraft();
  editing = true;
  message.textContent = "";
  controls();
  renderPanel();
  renderTimeline();
}
editButton.addEventListener("click", beginEdit);
cancelButton.addEventListener("click", () => {
  editing = false; resetDraft(); selection = undefined; message.textContent = "";
  controls(); renderPanel(); renderTimeline();
});
async function runAction(action: () => Promise<void>, label: string) {
  if (busy) return;
  busy = true;
  pause();
  message.textContent = "";
  loading(label);
  controls();
  renderPanel();
  // Give the browser a frame to paint the loading state before doing any work.
  await new Promise<void>((resolve) => requestAnimationFrame(() => { setTimeout(resolve, 0); }));
  try { await action(); }
  catch (error) { message.textContent = error instanceof Error ? error.message : String(error); }
  finally { busy = false; loading(); controls(); renderPanel(); renderTimeline(); }
}
applyButton.addEventListener("click", () => { void runAction(async () => {
  saved = await api<State>("/api/apply", "PUT", { revision: saved.project.revision ?? 0,
    captions: draft.captions, zooms: draft.zooms, values });
  editing = false;
  dirty = false;
  resetDraft();
  await loadPreview();
}, "Applying all changes..."); });
async function followJob(route: string, label: string) {
  let job = await api<Job>(route);
  while (job.state === "running") {
    const text = `${label} ${job.log.at(-1) ?? ""}`;
    byId("export-status").textContent = text;
    loading(text);
    await sleep(700);
    job = await api<Job>(route);
  }
  saved = await api<State>("/api/state");
  if (job.state === "failed") throw new Error(job.error ?? `${label} failed`);
  byId("export-status").textContent = route === "/api/voice" ? "Voice regenerated" : `Exported ${saved.exportFile}`;
  return job;
}
async function regenerate() {
  await runAction(async () => {
    await api("/api/voice", "POST");
    const revision = saved.project.revision;
    try { await followJob("/api/voice", "Regenerating voice..."); }
    finally {
      // Load audio published for the captions that succeeded, even if others failed.
      if (saved.project.revision !== revision) { resetDraft(); await loadPreview(); }
    }
  }, "Connecting to Amazon Polly...");
}
exportButton.addEventListener("click", () => { void runAction(async () => {
  await api("/api/export", "POST");
  await followJob("/api/export", "Exporting MP4...");
}, "Preparing export..."); });

function renderTimeline() {
  if (!saved) return;
  const project = editing ? draft : saved.project;
  const settings = editing ? values : saved.values;
  const percent = (ms: number) => `${ms / project.durationMs * 100}%`;
  const ruler = el("div", { className: "ruler" });
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300].find((s) => project.durationMs / zoom / 1_000 / s <= 12) ?? 600;
  for (let ms = 0; ms <= project.durationMs; ms += step * 1_000) {
    const tick = el("span", { textContent: clock(ms).replace(/\.0$/u, "") });
    tick.style.left = percent(ms); ruler.append(tick);
  }
  const lane = (name: string, nodes: HTMLElement[]) => {
    const node = el("div", { className: "lane" }, ...nodes); node.dataset.label = name; return node;
  };
  const block = (kind: "effect" | "caption" | "audio", index: number, startMs: number, endMs: number, label: string, enabled = true) => {
    const selected = selection?.kind === kind && selection.index === index;
    const node = el("div", { className: `block ${kind}${enabled ? "" : " off"}${selected ? " selected" : ""}`,
      title: `${label} (${clock(startMs)} - ${clock(endMs)})`, tabIndex: 0, role: "button" },
    el("span", { className: "clip-label", textContent: label }));
    node.dataset.kind = kind; node.dataset.index = String(index);
    node.style.left = percent(startMs); node.style.width = percent(endMs - startMs);
    const select = () => {
      if (busy || kind === "audio") return;
      selection = { kind, index };
      pause(); seek(kind === "effect" ? project.zooms[index].actionMs : startMs);
      renderPanel(); renderTimeline();
    };
    node.addEventListener("keydown", (event) => { if (event.key === "Enter") select(); });
    node.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
      if (busy || kind === "audio") return;
      if (!editing) { select(); return; }
      pause();
      selection = { kind, index };
      const item = kind === "effect" ? draft.zooms[index] : draft.captions[index];
      const before = { ...item };
      const edge = (event.target as HTMLElement).dataset.edge;
      const x = event.clientX;
      let moved = false;
      node.setPointerCapture(event.pointerId);
      const move = (pointer: PointerEvent) => {
        let delta = Math.round((pointer.clientX - x) / tracks.getBoundingClientRect().width * draft.durationMs / 10) * 10;
        if (Math.abs(pointer.clientX - x) < 3 && !moved) return;
        moved = true;
        const clips = kind === "effect" ? draft.zooms : draft.captions;
        const demo = demoRange(draft);
        const lower = clips[index - 1]?.endMs ?? demo.start;
        const upper = clips[index + 1]?.startMs ?? demo.end;
        const minimum = kind === "effect" ? 600 : Math.min(400,
          saved.project.captions[index].endMs - saved.project.captions[index].startMs);
        if (edge === "start") item.startMs = Math.max(lower, Math.min(before.endMs - minimum, before.startMs + delta));
        else if (edge === "end") item.endMs = Math.min(upper, Math.max(before.startMs + minimum, before.endMs + delta));
        else {
          delta = Math.max(lower - before.startMs, Math.min(upper - before.endMs, delta));
          item.startMs = before.startMs + delta; item.endMs = before.endMs + delta;
        }
        if ("actionMs" in item && "actionMs" in before) item.actionMs =
          Math.max(item.startMs, Math.min(item.endMs - 1, Number(before.actionMs) + (edge ? 0 : delta)));
        if ("transitionMs" in item && item.transitionMs !== undefined) item.transitionMs = Math.min(item.transitionMs, Math.floor((item.endMs - item.startMs) / 2));
        node.style.left = percent(item.startMs); node.style.width = percent(item.endMs - item.startMs);
        markDirty();
      };
      const end = () => {
        node.removeEventListener("pointermove", move); node.removeEventListener("pointerup", end); node.removeEventListener("pointercancel", end);
        if (!moved) seek(kind === "effect" ? draft.zooms[index].actionMs : item.startMs);
        renderPanel(); renderTimeline();
      };
      node.addEventListener("pointermove", move); node.addEventListener("pointerup", end); node.addEventListener("pointercancel", end);
    });
    if (editing && kind !== "audio") for (const edge of ["start", "end"]) {
      const handle = el("span", { className: `handle ${edge}` }); handle.dataset.edge = edge; node.append(handle);
    }
    return node;
  };
  playhead = el("div", { className: "playhead" });
  tracks.replaceChildren(ruler,
    lane("Effects", project.zooms.map((effect, index) => block("effect", index, effect.startMs, effect.endMs, effect.kind ?? "Zoom", settings[`zoom${effect.candidateId}`] !== false))),
    lane("Captions", project.captions.map((cue, index) => block("caption", index, cue.startMs, cue.endMs, cue.text))),
    lane("Voice", [block("audio", 0, saved.project.audioStartMs, saved.project.audioStartMs + saved.project.audioDurationMs,
      saved.voiceDirty ? "Voice needs regeneration" : "Narration")]), playhead);
  draw();
}
function setZoom(next: number) {
  zoom = Math.max(1, Math.min(MAX_ZOOM, next));
  tracks.style.width = `${zoom * 100}%`;
  byId("zoom-level").textContent = `${zoom}×`;
  zoomOut.disabled = zoom <= 1;
  zoomIn.disabled = zoom >= MAX_ZOOM;
  renderTimeline();
  trackScroll.scrollLeft = current / saved.project.durationMs * tracks.offsetWidth - trackScroll.clientWidth / 2;
}
// Open zoomed in far enough that a typical caption is wide enough to read and grab.
function readableZoom() {
  const lengths = saved.project.captions.map((cue) => cue.endMs - cue.startMs).sort((a, b) => a - b);
  if (!lengths.length) return 1;
  const pixels = lengths[lengths.length >> 1] / saved.project.durationMs * trackScroll.clientWidth;
  let level = 1;
  while (level < MAX_ZOOM && pixels * level < 56) level *= 2;
  return level;
}
zoomOut.addEventListener("click", () => setZoom(zoom / 2));
zoomIn.addEventListener("click", () => setZoom(zoom * 2));
byId("zoom-fit").addEventListener("click", () => setZoom(1));
trackScroll.addEventListener("wheel", (event) => {
  if (!event.ctrlKey) return;
  event.preventDefault();
  setZoom(event.deltaY < 0 ? zoom * 2 : zoom / 2);
}, { passive: false });
tracks.addEventListener("pointerdown", (event) => {
  if (busy || (event.target as HTMLElement).closest(".block")) return;
  tracks.setPointerCapture(event.pointerId);
  const rect = tracks.getBoundingClientRect();
  seek((event.clientX - rect.left) / rect.width * saved.project.durationMs);
});
tracks.addEventListener("pointermove", (event) => {
  if (busy || !tracks.hasPointerCapture(event.pointerId)) return;
  const rect = tracks.getBoundingClientRect();
  seek((event.clientX - rect.left) / rect.width * saved.project.durationMs);
});

try {
  saved = await api<State>("/api/state");
  resetDraft();
  renderPanel();
  setZoom(readableZoom());
  await runAction(async () => {
    await loadPreview();
    if (saved.voice.state === "running" || saved.export.state === "running") {
      const voice = saved.voice.state === "running";
      await followJob(voice ? "/api/voice" : "/api/export", voice ? "Regenerating voice..." : "Exporting MP4...");
      resetDraft(); await loadPreview();
    }
  }, "Loading video...");
} catch (error) {
  loading();
  message.textContent = error instanceof Error ? error.message : String(error);
}
