// Check editor preparation and timeline behavior with small test fixtures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mount } from "./animation.ts";
import { compositionHtml } from "./composition.ts";
import { prepareEditor } from "./prepare-editor.ts";
import { cameraPath, cameraTransform, projectVariables, readCaptionText, readCaptions, readCursor, readEditorDraft,
  readSettings, readZooms, type EditorProject } from "./project.ts";

const zooms = {
  timeUnit: "ms", timeOrigin: "recording",
  zooms: [
    { id: 1, startMs: 200, endMs: 1_400, actionMs: 600, scale: 2,
      focus: [{ t: 200, x: 0.4, y: 0.4 }, { t: 900, x: 0.7, y: 0.4 }] },
    { id: 2, startMs: 1_600, endMs: 2_800, actionMs: 2_000, scale: 2,
      focus: [{ t: 1_600, x: 0.7, y: 0.7 }] },
  ],
};
const pointer = {
  timeUnit: "ms", incomplete: true,
  events: [
    { type: "viewport", t: 0, width: 640, height: 360 },
    { type: "pointermove", t: 100, x: 320, y: 180 },
    { type: "pointermove", t: 500, x: 480, y: 270 },
    { type: "leave", t: 1_000 },
    { type: "viewport", t: 1_100, width: 640, height: 360, visualViewport: { x: 50, y: 20, width: 320, height: 180 } },
    { type: "pointermove", t: 1_200, x: 210, y: 110 },
    { type: "pagehide", t: 2_000 },
    { type: "pointermove", t: 2_200, x: 210, y: 110 },
  ],
};
const srt = "1\n00:00:00,250 --> 00:00:01,250\nReview the final audio.\n\n2\n00:00:01,500 --> 00:00:02,800\nKeep the important zooms.";

test("actual animation preserves zoom choices, blur and cursor visibility across random and backward seeks", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  const project = {
    width: 640, height: 360, durationMs: 4_000, audioStartMs: 0, audioTrimMs: 0, audioDurationMs: 3_000,
    zooms: readZooms(zooms, 3_000), captions: readCaptions(srt, 3_000),
    cursor: readCursor(pointer, 3_000).samples, warnings: [],
  };
  const camera = { translateX: 0, translateY: 0, scale: 1, filter: "blur(0px)" };
  const cursor = { translateX: 0, translateY: 0, opacity: 0, dataset: {} };
  const captions = { dataset: {}, style: {} };
  // Anime.js supports plain-object targets; mock only the DOM lookup boundary.
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { querySelector: (selector: string) => {
      if (selector === "#camera") return camera;
      if (selector === "#cursor") return cursor;
      if (selector === "#captions") return captions;
      return null;
    } },
  });
  let timeline: ReturnType<typeof mount> | undefined;
  try {
    timeline = mount(project, { zoomStyle: "Blur", cursorStyle: "Neon", captionsEnabled: true });
    timeline.seek(800);
    assert.ok(camera.scale > 1.6);
    const first = { x: camera.translateX, y: camera.translateY, scale: camera.scale };
    // The camera pans to the next focus point while staying zoomed.
    timeline.seek(1_300);
    assert.ok(camera.scale > 1.9 && camera.translateX < first.x - 100);
    timeline.seek(3_900);
    assert.equal(camera.scale, 1);
    timeline.seek(800);
    assert.deepEqual({ x: camera.translateX, y: camera.translateY, scale: camera.scale }, first);
    timeline.seek(400);
    assert.equal(camera.filter, "blur(3px)");
    timeline.seek(800);
    assert.equal(camera.filter, "blur(0px)");
    timeline.seek(1_050);
    assert.equal(cursor.opacity, 0);
    timeline.seek(1_500);
    assert.equal(cursor.opacity, 1);
    assert.equal(cursor.translateX, 320);
    timeline.seek(2_200);
    assert.equal(cursor.opacity, 0);
    timeline.seek(1_500);
    assert.equal(cursor.opacity, 1);
    timeline.cancel();
    Object.assign(camera, { translateX: 0, translateY: 0, scale: 1, filter: "blur(0px)" });
    timeline = mount(project, { zoom1: false, zoomStyle: "Smooth", cursorStyle: "Original" });
    timeline.seek(800);
    assert.equal(camera.scale, 1);
    assert.equal(cursor.opacity, 0);
    timeline.seek(2_100);
    assert.ok(camera.scale > 1.6);
    assert.equal(camera.filter, "blur(0px)");
    timeline.seek(0);
    assert.equal(camera.scale, 1);
  } finally {
    timeline?.cancel();
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("validates zooms and springs the camera in, along the focus path, and back out", () => {
  const parsed = readZooms(zooms, 3_000);
  assert.equal(parsed.length, 2);
  const path = cameraPath(parsed, 4_000);
  const at = (t: number) => path.filter((frame) => frame.t <= t).at(-1)!;
  assert.deepEqual(at(150), { t: 0, scale: 1, x: 0.5, y: 0.5 });
  assert.ok(at(800).scale > 1.95 && Math.abs(at(800).x - 0.4) < 0.01);
  assert.ok(Math.abs(at(1_400).x - 0.7) < 0.02);
  assert.equal(at(4_000).scale, 1);
  const early = cameraPath([{ ...parsed[0], startMs: 0, focus: [{ ...parsed[0].focus[0], t: 0 }] }], 2_000);
  assert.equal(early[0].scale, 1);
  assert.ok(early.find(({ t }) => t >= 600)!.scale > 1.9);
  assert.deepEqual(cameraTransform({ t: 0, scale: 2, x: 0.25, y: 0.75 }, 640, 360), {
    translateX: 0, translateY: -360, scale: 2,
  });
  const bad = (zoom: object) => ({ ...zooms, zooms: [{ ...zooms.zooms[0], ...zoom }] });
  assert.throws(() => readZooms({ ...zooms, timeOrigin: "narration" }, 3_000), /recording timeline/);
  assert.throws(() => readZooms(zooms, 2_000), /out-of-range/);
  assert.throws(() => readZooms({ ...zooms, zooms: [zooms.zooms[0], zooms.zooms[0]] }, 3_000), /Invalid/);
  assert.throws(() => readZooms(bad({ focus: [{ t: 200, x: 0.1, y: 0.4 }] }), 3_000), /within the video/);
  assert.throws(() => readZooms(bad({ focus: [{ t: 100, x: 0.4, y: 0.4 }] }), 3_000), /inside the zoom/);
  assert.throws(() => readZooms({
    ...zooms, zooms: [zooms.zooms[0], { ...zooms.zooms[1], startMs: 1_000 }],
  }, 3_000), /overlapping/);
});

test("validates batched timing and effect edits without accepting source-media changes", () => {
    const project: EditorProject = { width: 640, height: 360, durationMs: 3_000, audioStartMs: 0,
      audioTrimMs: 0, audioDurationMs: 3_000, zooms: readZooms(zooms, 3_000), captions: readCaptions(srt, 3_000), cursor: [], warnings: [] };
    const input = { revision: 0, captions: project.captions.map((cue) => ({ ...cue, startMs: cue.startMs + 50 })),
      zooms: project.zooms.map((zoom) => ({ ...zoom, kind: "Pan", easing: "Linear", transitionMs: 150 })),
      values: readSettings(projectVariables(project), {}), audioFile: "/outside.wav", width: 2 };
    const next = readEditorDraft(project, input);
    assert.equal(next.project.width, 640);
    assert.equal(next.project.audioFile, undefined);
    assert.equal(next.project.zooms[0].kind, "Pan");
    assert.equal(next.project.captions[0].startMs, 300);
    assert.equal(next.project.revision, 1);
    assert.throws(() => readEditorDraft(next.project, input), /another tab/u);
    assert.throws(() => readEditorDraft(project, { ...input, zooms: [{ ...input.zooms[0], kind: "Unknown" }] }), /motion/u);
    assert.throws(() => readEditorDraft(project, { ...input, captions: [input.captions[0], { ...input.captions[1], startMs: 400 }] }), /non-overlapping/u);
    assert.throws(() => readEditorDraft(project, { ...input, zooms: [{ ...input.zooms[0], transitionMs: 900 }] }), /motion/u);
});

test("fade, spotlight and caption motion seek deterministically in both directions", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "document");
    const camera = { translateX: 0, translateY: 0, scale: 1, opacity: 1, filter: "blur(0px)" };
    const cursor = { dataset: {}, opacity: 0 };
    const captions = { dataset: {}, style: {} };
    const spot = { opacity: 0 };
    const span = { opacity: 0, translateY: 0, style: {} };
    Object.defineProperty(globalThis, "document", { configurable: true, value: {
      querySelector: (selector: string) => ({ "#camera": camera, "#cursor": cursor, "#captions": captions,
        "#spotlight-2": spot, "#caption-1 span": span })[selector as "#camera"] ?? null,
    } });
    let timeline: ReturnType<typeof mount> | undefined;
    try {
      const project: EditorProject = { width: 640, height: 360, durationMs: 3_000, audioStartMs: 0, audioTrimMs: 0,
        audioDurationMs: 3_000, cursor: [], warnings: [], captions: [{ startMs: 200, endMs: 1_300, text: "Hello" }],
        zooms: readZooms(zooms, 3_000).map((zoom, index) => ({ ...zoom, kind: index ? "Spotlight" : "Fade" })) };
      timeline = mount(project, { captionsEnabled: true, captionAnimation: "Slide", captionSize: 5, captionColor: "#aabbcc" });
      timeline.seek(800);
      assert.equal(camera.scale, 1);
      assert.equal(camera.opacity, 0.25);
      assert.equal(span.opacity, 1);
      timeline.seek(2_100);
      assert.equal(spot.opacity, 1);
      assert.equal(camera.opacity, 1);
      assert.equal(span.opacity, 0);
      timeline.seek(800);
      assert.equal(camera.opacity, 0.25);
      assert.equal(spot.opacity, 0);
      timeline.seek(250);
      assert.ok(span.opacity > 0 && span.opacity < 1);
      assert.ok(span.translateY > 0);
    } finally {
      timeline?.cancel();
      if (original) Object.defineProperty(globalThis, "document", original);
      else Reflect.deleteProperty(globalThis, "document");
    }
});

test("only the active caption is visible from browser-default opacity across forward and backward seeks", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  let timeline: ReturnType<typeof mount> | undefined;
  try {
    for (const mode of ["preview", "render"] as const) {
      for (const captionAnimation of ["None", "Fade", "Slide"]) {
        const spans = Array.from({ length: 3 }, () => ({ opacity: 1, translateY: 0, style: {} }));
        const nodes = {
          "#camera": { translateX: 0, translateY: 0, scale: 1, filter: "blur(0px)" },
          "#cursor": { dataset: {}, style: {} },
          "#captions": { dataset: {}, style: {} },
          ...Object.fromEntries(spans.map((span, index) => [`#caption-${index + 1} span`, span])),
        };
        Object.defineProperty(globalThis, "document", { configurable: true, value: {
          querySelector: (selector: string) => nodes[selector as keyof typeof nodes] ?? null,
        } });
        const project: EditorProject = {
          width: 640, height: 360, durationMs: 5_000, audioStartMs: 0, audioTrimMs: 0, audioDurationMs: 5_000,
          zooms: [], cursor: [], warnings: [], captions: [
            { startMs: 500, endMs: 1_500, text: "First" },
            { startMs: 1_500, endMs: 2_500, text: "Second" },
            { startMs: 3_000, endMs: 4_000, text: "Third" },
          ],
        };
        timeline = mount(project, { captionsEnabled: true, captionAnimation }, mode);
        for (const [time, active] of [[0, -1], [1_000, 0], [2_000, 1], [2_750, -1],
          [3_500, 2], [4_500, -1], [1_000, 0], [0, -1]]) {
          timeline.seek(time);
          assert.deepEqual(spans.map((span) => span.opacity), spans.map((_, index) => index === active ? 1 : 0),
            `${mode}, ${captionAnimation}, ${time}ms`);
        }
        timeline.cancel();
      }
    }
  } finally {
    timeline?.cancel();
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("preview cursor seeks efficiently with a recording-length sample track", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  const cursor = { dataset: {}, style: { transform: "", opacity: "" } };
  const camera = { style: {}, dataset: {} };
  const captions = { dataset: {}, style: {} };
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    querySelector: (selector: string) => ({ "#camera": camera, "#cursor": cursor, "#captions": captions })[selector as "#camera"] ?? null,
  } });
  let timeline: ReturnType<typeof mount> | undefined;
  try {
    const project: EditorProject = {
      width: 640, height: 360, durationMs: 360_000, audioStartMs: 0, audioTrimMs: 0, audioDurationMs: 360_000,
      zooms: [], captions: [], warnings: [],
      cursor: Array.from({ length: 10_000 }, (_, i) => ({
        t: i * 36, x: i / 10_000, y: 0.5, visible: true,
      })),
    };
    timeline = mount(project, { cursorStyle: "Neon" }, "preview");
    timeline.seek(180_018);
    assert.equal(cursor.style.transform, "translate(320.032px, 180px)");
    assert.equal(cursor.style.opacity, "1");
    timeline.seek(180_000);
    assert.equal(cursor.style.transform, "translate(320px, 180px)");
    timeline.seek(0);
    assert.equal(cursor.style.transform, "translate(0px, 180px)");
  } finally {
    timeline?.cancel();
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("maps pointer geometry using the active viewport and does not invent tracking after pagehide", () => {
  const { samples, incomplete } = readCursor(pointer, 3_000);
  assert.equal(incomplete, true);
  assert.deepEqual(samples[1], { t: 100, x: 0.5, y: 0.5, visible: true });
  assert.deepEqual(samples.find((sample) => sample.t === 1_200), { t: 1_200, x: 0.5, y: 0.5, visible: true });
  assert.equal(samples.at(-1)?.t, 2_000);
  assert.equal(samples.at(-1)?.visible, false);
  assert.throws(() => readCursor({ ...pointer, events: [...pointer.events].reverse() }, 3_000), /unsorted/);
  const dense = readCursor({
    ...pointer, events: [pointer.events[0], ...Array.from({ length: 1_000 }, (_, i) =>
      ({ type: "pointermove", t: i + 1, x: i % 640, y: 100 }))],
  }, 3_000).samples;
  assert.ok(dense.length > 50 && dense.length < 70);
});

test("positions cursor samples inside the captured page when the video has letterbox bars", () => {
  const { samples } = readCursor({
    timeUnit: "ms", video: { width: 3_456, height: 2_234 },
    events: [
      { type: "viewport", t: 0, width: 1_728, height: 912, videoRect: [0, 205 / 2_234, 1, 1_824 / 2_234] },
      { type: "pointermove", t: 100, x: 864, y: 456 },
      { type: "pointermove", t: 200, x: 864, y: 0 },
    ],
  }, 1_000);
  assert.deepEqual(samples[1], { t: 100, x: 0.5, y: 0.5, visible: true });
  assert.deepEqual(samples[2], { t: 200, x: 0.5, y: 205 / 2_234, visible: true });
});

test("places the pointer inside the page area when tab capture letterboxes the page", () => {
  // A 1728x962 page centered in a 3456x2234 capture leaves 155 px bars above and below.
  const { samples } = readCursor({
    version: 1, timeUnit: "ms", video: { width: 3456, height: 2234 },
    events: [{ type: "viewport", t: 0, width: 1728, height: 962 }, { type: "pointermove", t: 10, x: 1728, y: 0 }],
  }, 1_000);
  assert.equal(samples[1].x, 1);
  assert.ok(Math.abs(samples[1].y * 2234 - 155) < 1e-6);
  assert.equal(samples[1].visible, true);
  const clicked = readCursor({
    version: 1, timeUnit: "ms", events: [{ type: "viewport", t: 0, width: 640, height: 360 },
      { type: "click", t: 10, x: 100, y: 120 }, { type: "pointermove", t: 11, x: 101, y: 120 }],
  }, 1_000).samples;
  assert.equal(clicked.find((sample) => sample.t === 10)?.click, true);
});

test("reads final-audio SRT without borrowing old word timings or interpreting markup", () => {
  assert.deepEqual(readCaptions(`\uFEFF${srt.replace(/\n/gu, "\r\n")}`, 3_000)[0], {
    startMs: 250, endMs: 1_250, text: "Review the final audio.",
  });
  const long = readCaptions(`1\n00:00:00,000 --> 00:00:06,000\n${"A readable caption. ".repeat(10)}`, 6_000);
  assert.ok(long.length > 1);
  assert.equal(long[0].startMs, 0);
  assert.equal(long.at(-1)?.endMs, 6_000);
  assert.ok(long.every((cue) => cue.text.length <= 76));
  assert.throws(() => readCaptions(srt, 1_000), /out-of-range/);
  assert.throws(() => readCaptions("1\n00:00:70,000 --> 00:01:12,000\nInvalid", 80_000), /timestamp/);
  assert.throws(() => readCaptions("", 3_000), /empty/);
});

test("preserves short imported cues through caption edits without allowing shorter timings", () => {
  const captions = readCaptions("1\n00:00:00,000 --> 00:00:00,390\nYes\n\n2\n00:00:00,500 --> 00:00:00,890\nNext step.", 1_000);
  assert.deepEqual(captions.map(({ startMs, endMs }) => [startMs, endMs]), [[0, 390], [500, 890]]);
  const project: EditorProject = { width: 640, height: 360, durationMs: 1_000, audioStartMs: 0,
    audioTrimMs: 0, audioDurationMs: 1_000, captions, zooms: [], cursor: [], warnings: [] };
  const draft = { revision: 0, captions: captions.map((cue) => ({ ...cue })), zooms: [], values: {} };
  draft.captions[0].text = "Okay";
  assert.equal(readEditorDraft(project, draft).project.captions[0].text, "Okay");
  assert.throws(() => readEditorDraft(project, { ...draft, captions: [{ ...captions[0], endMs: 380 }, captions[1]] }), /minimum/);
  const dense = { ...project, captions: [{ startMs: 0, endMs: 500, text: "A fast transcribed caption that already exceeds the editing readability limit." }] };
  assert.equal(readEditorDraft(dense, { ...draft, captions: dense.captions }).project.captions[0].text, dense.captions[0].text);
  assert.throws(() => readEditorDraft(dense, { ...draft, captions: [{ ...dense.captions[0], text: dense.captions[0].text + " More." }] }), /too long/);
  assert.throws(() => readCaptions(`1\n00:00:00,000 --> 00:00:00,390\n${"Too many words. ".repeat(10)}`, 1_000), /too quickly/);
});

test("prepares a self-contained review project, replaces audio, and never overwrites user edits", async () => {
  const recording = await mkdtemp(join(tmpdir(), "demo-arc-editor-test-"));
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-nostdin", ...args]);
  try {
    await mkdir(join(recording, "step-2-classify-zoom"));
    await mkdir(join(recording, "step-4-generate-voiceover"));
    await writeFile(join(recording, "step-2-classify-zoom", "zoom-points.json"), JSON.stringify(zooms));
    await writeFile(join(recording, "pointer-events.json"), JSON.stringify(pointer));
    ffmpeg("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=3",
      "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=24000:duration=3",
      "-c:v", "libvpx-vp9", "-c:a", "libopus", join(recording, "recording.webm"));
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=220:sample_rate=24000:duration=3",
      "-c:a", "pcm_s16le", join(recording, "step-4-generate-voiceover", "voiceover.wav"));
    await writeFile(join(recording, "step-4-generate-voiceover", "voiceover.srt"),
      srt.replace("Keep the important zooms.", "Don't run <script>alert('x')</script> & friends."));
    const voiceover = join(recording, "step-4-generate-voiceover", "voiceover.wav");
    const writeVoiceover = (seconds: number) => ffmpeg("-y", "-f", "lavfi",
      "-i", `sine=frequency=220:sample_rate=24000:duration=${seconds}`, "-c:a", "pcm_s16le", voiceover);
    writeVoiceover(3.5);
    await assert.rejects(() => prepareEditor(recording), /outlasts the video/);
    writeVoiceover(3);
    await assert.rejects(() => prepareEditor(recording, { captions: join(recording, "missing.srt") }), /not found/);
    const { output, project } = await prepareEditor(recording);
    const variables = projectVariables(project);
    assert.equal(variables.filter((v) => v.id.startsWith("zoom") && v.type === "boolean").length, 2);
    assert.equal(variables.find((v) => v.id === "captionStyle")?.options?.length, 6);
    assert.ok(variables.filter((v) => v.type === "enum")
      .every((v) => v.options?.every((option) => option.label === option.value && option.value)));
    assert.equal(variables.find((v) => v.id === "captionsEnabled")?.default, false);
    assert.equal(project.captions[0].startMs, 250);
    assert.ok(project.warnings.some((warning) => warning.includes("incomplete")));
    const html = await readFile(join(output, "index.html"), "utf8");
    assert.ok(html.includes('id="zoom-1"') && html.includes('id="zoom-2"'));
    assert.ok(html.includes("&lt;script&gt;"));
    assert.ok(!html.includes("<script>alert"));
    assert.ok(html.includes('data-volume="0" muted'));
    const streams = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries",
      "stream=codec_type", "-of", "json", join(output, "assets", "screen.mp4")], { encoding: "utf8" }));
    assert.deepEqual(streams.streams, [{ codec_type: "video" }]);
    assert.deepEqual(await readFile(join(output, "assets", "voiceover.wav")),
      await readFile(join(recording, "step-4-generate-voiceover", "voiceover.wav")));
    await writeFile(join(output, "user-edits.txt"), "Keep my choices");
    await assert.rejects(() => prepareEditor(recording), /already exists/);
    assert.equal(await readFile(join(output, "user-edits.txt"), "utf8"), "Keep my choices");
    assert.ok(!(await readdir(recording)).some((name) => name.startsWith(".editor-")));
    const noCaptions = { ...project, captions: [], cursor: [] };
    assert.ok(!projectVariables(noCaptions).some((v) => v.id === "captionsEnabled" || v.id === "cursorStyle"));
    assert.ok(compositionHtml(noCaptions).includes('data-no-timeline'));
  } finally {
    await rm(recording, { recursive: true, force: true });
  }
});

test("fails explicitly when the final voice-over is missing", async () => {
  const recording = await mkdtemp(join(tmpdir(), "demo-arc-editor-missing-"));
  try {
    await assert.rejects(() => prepareEditor(recording), /Missing final voice-over/);
  } finally {
    await rm(recording, { recursive: true, force: true });
  }
});
