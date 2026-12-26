// Validate recording data and describe the controls shown in the editor.
import type { StoryText } from "../story/contract.ts";
export type FocusPoint = { t: number; x: number; y: number };
export type Zoom = {
  id: number;
  startMs: number;
  endMs: number;
  actionMs: number;
  scale: number;
  focus: FocusPoint[];
  crop: [number, number, number, number];
  kind?: "Zoom" | "Pan" | "Spotlight" | "Fade";
  easing?: "Smooth" | "Linear" | "Snappy";
  transitionMs?: number;
  candidateId: number;
};
// originalText keeps the transcribed line once a caption is edited, so its voice-over can be regenerated.
export type Caption = { startMs: number; endMs: number; text: string; originalText?: string };
export type CursorSample = { t: number; x: number; y: number; visible: boolean; click?: boolean };
export type StoryTimelineScene = {
  phase: "intro" | "outro";
  sceneId: string;
  startMs: number;
  durationMs: number;
  narrationDurationMs: number;
  video: string;
  audio: string;
  overlayText: StoryText[];
};
export type EditorProject = {
  width: number;
  height: number;
  durationMs: number;
  audioStartMs: number;
  audioTrimMs: number;
  audioDurationMs: number;
  zooms: Zoom[];
  captions: Caption[];
  cursor: CursorSample[];
  warnings: string[];
  revision?: number;
  settings?: Settings;
  voiceSignature?: string;
  audioFile?: string;
  storyTimeline?: { demoStartMs: number; demoDurationMs: number; scenes: StoryTimelineScene[] };
};
export type Variable = {
  id: string;
  type: "boolean" | "enum" | "number" | "color" | "string";
  label: string;
  description: string;
  default: boolean | string | number;
  options?: { label: string; value: string }[];
  min?: number;
  max?: number;
  step?: number;
};
export type Settings = Record<string, boolean | string | number>;
const choices = (...values: string[]) => values.map((value) => ({ label: value, value }));

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const ms = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const positive = (value: unknown): value is number => finite(value) && value > 0;

function zoomCrop(scale: number, { x, y }: FocusPoint): Zoom["crop"] {
  const size = 1 / scale;
  return [Math.min(1 - size, Math.max(0, x - size / 2)), Math.min(1 - size, Math.max(0, y - size / 2)), size, size];
}

type SavedProject = Omit<EditorProject, "audioStartMs" | "audioTrimMs" | "zooms"> & {
  audioStartMs?: number;
  audioTrimMs?: number;
  zooms: (Omit<Zoom, "crop" | "candidateId"> & Partial<Pick<Zoom, "crop" | "candidateId">>)[];
};

export function normalizeEditorProject(project: SavedProject): EditorProject {
  return {
    ...project,
    audioStartMs: project.audioStartMs ?? 0,
    audioTrimMs: project.audioTrimMs ?? 0,
    zooms: project.zooms.map((zoom) => ({
      ...zoom, candidateId: zoom.candidateId ?? zoom.id, crop: zoom.crop ?? zoomCrop(zoom.scale, zoom.focus[0]),
    })),
  };
}

// Require ordered, non-overlapping zooms whose camera stays inside the video.
export function readZooms(input: unknown, durationMs: number, maxScale = 4): Zoom[] {
  if (!record(input) || input.timeUnit !== "ms" || input.timeOrigin !== "recording" || !Array.isArray(input.zooms)) {
    throw new Error("Expected Step 2 zoom-points.json on the recording timeline");
  }
  const ids = new Set<number>();
  const result: Zoom[] = [];
  for (const item of input.zooms as unknown[]) {
    if (!record(item) || !ms(item.id) || item.id === 0 || ids.has(item.id) ||
      !ms(item.startMs) || !ms(item.endMs) || !ms(item.actionMs) ||
      item.endMs > durationMs || item.endMs - item.startMs < 600 ||
      item.actionMs < item.startMs || item.actionMs >= item.endMs ||
      (result.length > 0 && item.startMs < result[result.length - 1].endMs) ||
      !finite(item.scale) || item.scale < 1 || item.scale > maxScale ||
      !Array.isArray(item.focus) || !item.focus.length) {
      throw new Error("Invalid, overlapping, or out-of-range zoom");
    }
    const scale = item.scale;
    const half = 0.5 / scale - 1e-4; // Step 2 rounds focus to four decimals.
    const focus: FocusPoint[] = [];
    for (const point of item.focus as unknown[]) {
      if (!record(point) || !ms(point.t) || !finite(point.x) || !finite(point.y) ||
        point.t < item.startMs || point.t > item.endMs || (focus.length > 0 && point.t < focus[focus.length - 1].t) ||
        point.x < half || point.x > 1 - half || point.y < half || point.y > 1 - half) {
        throw new Error("Zoom focus must be ordered, inside the zoom, and keep the view within the video");
      }
      focus.push({ t: point.t, x: point.x, y: point.y });
    }
    ids.add(item.id);
    result.push({
      id: item.id, candidateId: item.id, startMs: item.startMs, endMs: item.endMs, actionMs: item.actionMs, scale, focus,
      crop: zoomCrop(scale, focus[0]),
    });
  }
  return result;
}

// Convert pointer positions to video-relative coordinates and hide them when tracking stops.
export function readCursor(input: unknown, durationMs: number) {
  if (!record(input) || input.timeUnit !== "ms" || !Array.isArray(input.events)) {
    throw new Error("Expected pointer-events.json with millisecond timestamps");
  }
  let view: { x: number; y: number; width: number; height: number } | undefined;
  let videoRect: [number, number, number, number] = [0, 0, 1, 1];
  // Infer centered letterboxing when the capture did not record a content rectangle.
  const video = record(input.video) ? input.video : {};
  const frame = positive(video.width) && positive(video.height) ? { width: video.width, height: video.height } : undefined;
  let previousTime = -1;
  let stopped = false;
  const samples: CursorSample[] = [];
  for (const event of input.events as unknown[]) {
    if (!record(event) || typeof event.type !== "string" || !finite(event.t) ||
      event.t < 0 || event.t < previousTime) {
      throw new Error("Invalid or unsorted pointer event");
    }
    previousTime = event.t;
    if (event.t > durationMs || stopped) continue;
    if (["viewport", "leave", "pagehide", "pointercancel"].includes(event.type)) {
      samples.push({ t: event.t, x: 0, y: 0, visible: false });
      if (event.type === "pagehide") stopped = true;
      if (event.type === "viewport") {
        const vv = event.visualViewport;
        if (record(vv) && finite(vv.x) && finite(vv.y) && positive(vv.width) && positive(vv.height)) {
          view = { x: vv.x, y: vv.y, width: vv.width, height: vv.height };
        } else if (positive(event.width) && positive(event.height)) {
          view = { x: 0, y: 0, width: event.width, height: event.height };
        } else {
          throw new Error("Pointer viewport has invalid dimensions");
        }
        if (Array.isArray(event.videoRect) && event.videoRect.length === 4 &&
          event.videoRect.every(finite) && event.videoRect[0] >= 0 && event.videoRect[1] >= 0 &&
          event.videoRect[2] > 0 && event.videoRect[3] > 0 &&
          event.videoRect[0] + event.videoRect[2] <= 1.000001 &&
          event.videoRect[1] + event.videoRect[3] <= 1.000001) {
          videoRect = event.videoRect as [number, number, number, number];
        } else if (event.videoRect !== undefined) {
          throw new Error("Pointer viewport has an invalid video content rectangle");
        } else if (frame) {
          const layout = positive(event.width) && positive(event.height) ? { width: event.width, height: event.height } : view;
          const fit = Math.min(frame.width / layout.width, frame.height / layout.height);
          const width = layout.width * fit / frame.width;
          const height = layout.height * fit / frame.height;
          videoRect = [(1 - width) / 2, (1 - height) / 2, width, height];
        } else {
          videoRect = [0, 0, 1, 1];
        }
      }
    } else if (view && finite(event.x) && finite(event.y) &&
      ["pointermove", "pointerdown", "pointerup", "click", "cursor"].includes(event.type)) {
      const x = videoRect[0] + (event.x - view.x) / view.width * videoRect[2];
      const y = videoRect[1] + (event.y - view.y) / view.height * videoRect[3];
      const sample = {
        t: event.t, x, y, visible: x >= 0 && x <= 1 && y >= 0 && y <= 1,
        ...(event.type === "click" ? { click: true } : {}),
      };
      const last = samples.at(-1);
      // Bound animation size to roughly 60 samples/sec, preserving visibility boundaries.
      if (last?.visible && sample.visible && !last.click && !sample.click &&
        Math.floor(sample.t / 16) === Math.floor(last.t / 16)) samples[samples.length - 1] = sample;
      else samples.push(sample);
    }
  }
  return { samples, incomplete: input.incomplete === true };
}

function timestamp(value: string) {
  const match = /^(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})$/u.exec(value);
  if (!match) throw new Error(`Invalid SRT timestamp: ${value}`);
  return Number(match[1]) * 3_600_000 + Number(match[2]) * 60_000 + Number(match[3]) * 1_000 + Number(match[4]);
}

// Read final-audio captions without guessing when individual words were spoken.
export function readCaptions(srt: string, audioDurationMs: number): Caption[] {
  const cues: Caption[] = [];
  for (const block of srt.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").trim().split(/\n\s*\n/u)) {
    if (!block.trim()) continue;
    const lines = block.trim().split("\n");
    if (/^\d+$/u.test(lines[0])) lines.shift();
    const times = /^(\S+) --> (\S+)\s*$/u.exec(lines.shift() ?? "");
    if (!times) throw new Error("Expected plain SRT captions transcribed from the final voice-over");
    const startMs = timestamp(times[1]);
    const endMs = timestamp(times[2]);
    const text = lines.join(" ").replace(/\s+/gu, " ").trim();
    if (!text || endMs <= startMs || endMs > audioDurationMs + 80 ||
      (cues.length > 0 && startMs < cues[cues.length - 1].endMs)) {
      throw new Error("Empty, overlapping, or out-of-range final-audio caption");
    }
    // Break long cues into readable pages without inventing word-level timings.
    const pages: string[] = [];
    for (const word of text.split(" ")) {
      const last = pages.at(-1);
      if (last && last.length + word.length < 76) pages[pages.length - 1] += ` ${word}`;
      else pages.push(word);
    }
    if (pages.length === 1) {
      cues.push({ startMs, endMs, text });
      continue;
    }
    if ((endMs - startMs) / pages.length < 400) throw new Error("Captions change too quickly; shorten or retime the SRT");
    const weights = pages.map((page) => page.length);
    const total = weights.reduce((sum, length) => sum + length, 0);
    let consumed = 0;
    pages.forEach((page, index) => {
      const pageStart = startMs + Math.round((endMs - startMs) * consumed / total);
      consumed += weights[index];
      const pageEnd = startMs + Math.round((endMs - startMs) * consumed / total);
      if (pageEnd - pageStart < 400) throw new Error("Captions change too quickly; shorten or retime the SRT");
      cues.push({ startMs: pageStart, endMs: pageEnd, text: page });
    });
  }
  if (!cues.length) throw new Error("The captions file is empty");
  return cues;
}

// Edited caption text: one non-empty line that still fits the caption's on-screen time.
export function readCaptionText(input: unknown, caption: Caption) {
  if (typeof input !== "string") throw new Error("Caption text must be a string");
  const text = input.replace(/\s+/gu, " ").trim();
  if (!text) throw new Error("Caption text cannot be empty");
  if (text.length > 200) throw new Error("Caption text is too long (200 characters at most)");
  // About 25 characters per second is the upper limit for readable captions.
  if (text.length > Math.max(40, (caption.endMs - caption.startMs) / 40)) {
    throw new Error("Caption text is too long to read in this caption's time");
  }
  const original = caption.originalText ?? caption.text;
  return text === original ? { startMs: caption.startMs, endMs: caption.endMs, text }
    : { startMs: caption.startMs, endMs: caption.endMs, text, originalText: original };
}

export function storyOverlays(project: EditorProject) {
  return project.storyTimeline?.scenes.flatMap((scene, sceneIndex) => scene.overlayText.map(({ text }, index) => ({
    id: `storyOverlay${sceneIndex + 1}_${index + 1}`,
    label: `${scene.phase === "intro" ? "Intro" : "Outro"} overlay ${index + 1} · ${(scene.startMs / 1_000).toFixed(2)}s`,
    text, startMs: scene.startMs, durationMs: scene.durationMs,
  }))) ?? [];
}

export function demoRange(project: EditorProject) {
  const start = project.storyTimeline?.demoStartMs ?? 0;
  return { start, end: start + (project.storyTimeline?.demoDurationMs ?? project.durationMs) };
}

export function projectVariables(project: EditorProject): Variable[] {
  const variables: Variable[] = [
    { id: "zoomStyle", type: "enum", label: "Zoom animation", default: "Smooth",
      description: "Smooth camera motion, or a subtle blur during the zoom transition.",
      options: choices("Smooth", "Blur") },
    ...project.zooms.map((zoom, index): Variable => ({
      id: `zoom${zoom.id}`, type: "boolean", default: true,
      label: `Zoom ${index + 1} · ${(zoom.startMs / 1_000).toFixed(2)}–${(zoom.endMs / 1_000).toFixed(2)}s`,
      description: `Keep or discard this recommendation. ` +
        `Action at ${(zoom.actionMs / 1_000).toFixed(2)}s. The marker remains on the timeline.`,
    })),
  ];
  if (project.cursor.some((sample) => sample.visible)) variables.push({
    id: "cursorStyle", type: "enum", label: "Cursor highlight", default: "Original",
    description: "Adds a tracked highlight; the cursor captured in the source video cannot be removed.",
    options: choices("Original", "Neon", "Ring"),
  },
  { id: "cursorSize", type: "number", label: "Highlight size", default: 5, min: 1, max: 12, step: 0.5,
    description: "Diameter as a percentage of the video height." },
  { id: "cursorColor", type: "color", label: "Highlight color", default: "#a3ff12", description: "Cursor overlay color." },
  { id: "clickRipple", type: "boolean", label: "Click ripple", default: false,
    description: "Animate recorded clicks when click events are available." });
  if (project.captions.length) variables.push(
    { id: "captionsEnabled", type: "boolean", label: "Captions", default: false,
      description: "Show captions from the final voice-over SRT, with sentence-level timing." },
    { id: "captionStyle", type: "enum", label: "Caption style", default: "Clean",
      description: "Six readable caption treatments.", options: choices("Clean", "Boxed", "Bold", "Neon", "Editorial", "Contrast") },
    { id: "captionPosition", type: "enum", label: "Caption placement", default: "Bottom",
      description: "Centered horizontally, inside a 10% safe margin.", options: choices("Bottom", "Middle", "Top") },
    { id: "captionAnimation", type: "enum", label: "Caption motion", default: "None",
      description: "Entrance and exit motion.", options: choices("None", "Fade", "Slide") },
    { id: "captionSize", type: "number", label: "Font size", default: 4.2, min: 2, max: 8, step: 0.2,
      description: "Font size as a percentage of the video height." },
    { id: "captionColor", type: "color", label: "Text color", default: "#ffffff", description: "Caption text color." },
    { id: "captionBackground", type: "color", label: "Box color", default: "#101218", description: "Background for boxed styles." },
  );
  return [...variables, ...storyOverlays(project).map((overlay): Variable => ({
    id: overlay.id, type: "string", label: overlay.label, default: overlay.text,
    description: "Editable story overlay; clear to hide. Does not change narration.",
  }))];
}

// Spring constants from Cap's open-source camera: quick, without visible overshoot.
const SPRING = { stiffness: 200, damping: 40, mass: 2.25, stepMs: 8, frameMs: 33 };
export type CameraFrame = { t: number; scale: number; x: number; y: number };

// Simulate a spring camera that zooms to each enabled zoom and follows its focus path.
// The center keeps moving while zoomed out, so it is already aimed when the next zoom starts.
export function cameraPath(zooms: Zoom[], durationMs: number): CameraFrame[] {
  const targetAt = (t: number) => {
    const index = zooms.findIndex((zoom) => t < zoom.endMs);
    const zoom = zooms[index];
    if (!zoom || t < zoom.startMs) {
      const point = zoom?.focus[0] ?? zooms.at(-1)?.focus.at(-1) ?? { x: 0.5, y: 0.5 };
      return { scale: 1, x: point.x, y: point.y };
    }
    let point = zoom.focus[0];
    for (const candidate of zoom.focus) if (candidate.t <= t) point = candidate;
    return { scale: zoom.scale, x: point.x, y: point.y };
  };
  // Always open on the full frame so a zoom at 0 ms still springs in.
  const state = { ...targetAt(0), scale: 1 };
  const velocity = { scale: 0, x: 0, y: 0 };
  const view = (t: number): CameraFrame => {
    const scale = Math.max(1, state.scale);
    const half = 0.5 / scale;
    const round = (value: number) => Math.round(value * 10_000) / 10_000;
    return {
      t, scale: round(scale),
      x: round(Math.min(1 - half, Math.max(half, state.x))), y: round(Math.min(1 - half, Math.max(half, state.y))),
    };
  };
  const frames = [view(0)];
  let resting = true;
  for (let t = SPRING.stepMs; t <= durationMs + SPRING.stepMs; t += SPRING.stepMs) {
    const now = Math.min(t, durationMs);
    const target = targetAt(now);
    let moving = false;
    for (const key of ["scale", "x", "y"] as const) {
      const force = SPRING.stiffness * (target[key] - state[key]) - SPRING.damping * velocity[key];
      velocity[key] += force / SPRING.mass * SPRING.stepMs / 1_000;
      state[key] += velocity[key] * SPRING.stepMs / 1_000;
      if (Math.abs(target[key] - state[key]) < 1e-4 && Math.abs(velocity[key]) < 1e-3) {
        state[key] = target[key];
        velocity[key] = 0;
      } else moving = true;
    }
    const frame = view(now);
    const last = frames[frames.length - 1];
    const same = last.scale === frame.scale && last.x === frame.x && last.y === frame.y;
    // Rest periods collapse to a single hold; motion is sampled about 30 times per second.
    if (resting && !same) frames.push({ ...last, t: Math.max(last.t, now - SPRING.stepMs) });
    if ((!same && (now - frames[frames.length - 1].t >= SPRING.frameMs || !moving)) || now === durationMs) frames.push(frame);
    resting = same || !moving;
    if (now === durationMs) break;
  }
  return frames.filter((frame, index) => index === 0 || frame.t > frames[index - 1].t);
}

// With transform-origin 0 0, place the normalized view center at the middle of the frame.
export function cameraTransform(frame: CameraFrame, width: number, height: number) {
  return {
    translateX: width * (0.5 - frame.scale * frame.x),
    translateY: height * (0.5 - frame.scale * frame.y),
    scale: frame.scale,
  };
}

// Accept only declared settings with valid values; omitted settings use their defaults.
export function readSettings(variables: Variable[], input: unknown): Settings {
  if (!record(input)) throw new Error("Editor settings must be a JSON object");
  const ids = new Set(variables.map((variable) => variable.id));
  const unknown = Object.keys(input).find((key) => !ids.has(key));
  if (unknown !== undefined) throw new Error(`Unknown editor setting: ${unknown}`);
  return Object.fromEntries(variables.map((variable) => {
    const value = input[variable.id] ?? variable.default;
    const valid = variable.type === "boolean" ? typeof value === "boolean"
      : variable.type === "number" ? finite(value) && value >= variable.min! && value <= variable.max!
      : variable.type === "color" ? typeof value === "string" && /^#[\da-f]{6}$/iu.test(value)
      : variable.type === "string" ? typeof value === "string"
      : typeof value === "string" && !!variable.options?.some((option) => option.value === value);
    if (!valid) throw new Error(`Invalid value for ${variable.label}`);
    return [variable.id, value as boolean | string | number];
  }));
}

// Name prepared projects after the recording folder.
export function recordingName(projectPath: string) {
  const parts = projectPath.split(/[\\/]+/u).filter(Boolean);
  const folder = /^step-5-(story-)?editor$/u.test(parts.at(-1) ?? "") ? parts.at(-2) : parts.at(-1);
  return folder || "demo-arc";
}

export function exportFileName(name: string) {
  return `${name.replace(/[^\w.-]+/gu, "-").replace(/^[.-]+/u, "") || "demo-arc"}.mp4`;
}

export function narrationSignature(project: EditorProject) {
  return JSON.stringify(project.captions.map(({ startMs, endMs, text }) => [startMs, endMs, text]));
}

export type EditorDraft = { revision: number; captions: Caption[]; zooms: Zoom[]; values: Settings };

// Only editable fields cross this boundary; source media and tracking cannot be replaced by a request.
export function readEditorDraft(project: EditorProject, input: unknown): { project: EditorProject; values: Settings } {
  if (!record(input) || !Array.isArray(input.captions) || input.captions.length !== project.captions.length ||
    !Array.isArray(input.zooms) || input.zooms.length > 100) throw new Error("Invalid editor draft");
  if (input.revision !== (project.revision ?? 0)) {
    throw Object.assign(new Error("This project changed in another tab. Reload before editing."), { status: 409 });
  }
  const captions: Caption[] = [];
  const demo = demoRange(project);
  for (const [index, item] of input.captions.entries()) {
    const original = project.captions[index];
    const minimum = Math.min(400, original.endMs - original.startMs);
    if (!record(item) || !ms(item.startMs) || !ms(item.endMs) || item.endMs - item.startMs < minimum ||
      item.endMs > demo.end || item.startMs < (captions.at(-1)?.endMs ?? demo.start)) {
      throw new Error(`Caption ${index + 1}: use ordered, non-overlapping times inside the video (minimum ${minimum / 1_000} seconds)`);
    }
    const unchangedText = item.text === original.text && item.endMs - item.startMs >= original.endMs - original.startMs;
    captions.push(unchangedText ? { ...original, startMs: item.startMs, endMs: item.endMs }
      : readCaptionText(item.text, { ...original, startMs: item.startMs, endMs: item.endMs }));
  }
  const items = input.zooms;
  const points = items.map((item, index) => {
    if (!record(item)) throw new Error(`Effect ${index + 1}: invalid crop or ID`);
    const id = item.candidateId;
    const startMs = item.startMs;
    const endMs = item.endMs;
    const actionMs = item.actionMs;
    if (!ms(id) || id === 0 || !ms(startMs) || !ms(endMs) || !ms(actionMs) ||
      !Array.isArray(item.crop) || item.crop.length !== 4) {
      throw new Error(`Effect ${index + 1}: invalid crop or ID`);
    }
    const [x, y, size, height] = item.crop;
    if (!finite(x) || !finite(y) || !finite(size) || !finite(height) ||
      x < 0 || y < 0 || size < 0.1 || size > 1 || x + size > 1.000001 || y + size > 1.000001 ||
      Math.abs(height - size) > 1e-6) throw new Error(`Effect ${index + 1}: crop must be an in-bounds square`);
    if (startMs < demo.start || (project.storyTimeline && endMs > demo.end) ||
      endMs <= startMs || actionMs < startMs || actionMs >= endMs) {
      throw new Error(`Effect ${index + 1}: action and times must be inside the effect`);
    }
    const previous = project.zooms.find((zoom) => zoom.id === id);
    const center = { x: x + size / 2, y: y + size / 2 };
    const focus = (previous?.focus ?? [{ t: actionMs, ...center }]).map((point) => ({
      t: previous && previous.endMs > previous.startMs
        ? Math.round(startMs + (point.t - previous.startMs) * (endMs - startMs) / (previous.endMs - previous.startMs))
        : actionMs,
      x: center.x + (point.x - (previous?.focus[0].x ?? center.x)) * ((previous?.scale ?? 1) * size),
      y: center.y + (point.y - (previous?.focus[0].y ?? center.y)) * ((previous?.scale ?? 1) * size),
    }));
    const scale = 1 / size;
    const half = 0.5 / scale - 1e-4;
    const clamp = (value: number) => Math.min(1 - half, Math.max(half, value));
    return {
      id, startMs, endMs, actionMs, scale,
      focus: focus.map((point) => ({ ...point, x: clamp(point.x), y: clamp(point.y) })),
    };
  });
  const base = readZooms({ timeUnit: "ms", timeOrigin: "recording", zooms: points }, project.durationMs, 10);
  const zooms = base.map((zoom, index): Zoom => {
    const item = items[index] as Record<string, unknown>;
    if (!["Zoom", "Pan", "Spotlight", "Fade"].includes(String(item.kind ?? "Zoom")) ||
      !["Smooth", "Linear", "Snappy"].includes(String(item.easing ?? "Smooth")) ||
      (item.transitionMs !== undefined && (!ms(item.transitionMs) || item.transitionMs < 30 ||
        item.transitionMs > (zoom.endMs - zoom.startMs) / 2))) throw new Error(`Effect ${index + 1}: invalid motion settings`);
    return { ...zoom,
      kind: (item.kind ?? "Zoom") as Zoom["kind"], easing: (item.easing ?? "Smooth") as Zoom["easing"],
      ...(item.transitionMs === undefined ? {} : { transitionMs: item.transitionMs as number }) };
  });
  const next = { ...project, captions, zooms, revision: (project.revision ?? 0) + 1 };
  return { project: next, values: readSettings(projectVariables(next), input.values) };
}

export function escapeHtml(text: string) {
  return text.replace(/[&<>"']/gu, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}
