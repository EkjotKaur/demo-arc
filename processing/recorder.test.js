// Exercise the real tracker and recorder across separate browser-clock/message boundaries.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { buildGroups } from "./step-2-classify-zoom/candidates.ts";
import { readCursor } from "./step-5-prepare-editor/project.ts";

const trackerSource = await readFile(new URL("../extension/recorder/pointer-tracker.js", import.meta.url), "utf8");
const recorderBundle = (await build({
  entryPoints: [new URL("../extension/recorder/recorder.js", import.meta.url).pathname],
  bundle: true, format: "iife", platform: "browser", write: false,
  plugins: [{
    name: "test-zip-adapter",
    setup(builder) {
      builder.onResolve({ filter: /client-zip\.js$/ }, () => ({ path: "client-zip", namespace: "test" }));
      builder.onLoad({ filter: /.*/, namespace: "test" }, () => ({
        contents: "export const downloadZip = (files) => globalThis.__zipAdapter(files);",
      }));
    },
  }],
})).outputFiles[0].text;

class Target {
  handlers = new Map();
  addEventListener(type, handler, options = {}) {
    const listeners = this.handlers.get(type) ?? new Set();
    listeners.add(handler);
    this.handlers.set(type, listeners);
    options.signal?.addEventListener("abort", () => listeners.delete(handler), { once: true });
  }
  emit(type, data = {}) {
    for (const handler of this.handlers.get(type) ?? []) handler({ type, ...data });
  }
}

function harness({
  trackerClock = 500_000, timeOriginSkew = 0, missingTracker = false, rejectEvents = false, dropEvents = false,
  videoWidth = 1_000, videoHeight = 1_000, viewportWidth = 1_000, viewportHeight = 1_000,
} = {}) {
  let elapsed = 0;
  let recorderMessage;
  let trackerMessage;
  let archive;
  let archiveNames;
  const recorders = [];
  const intervals = new Set();
  const tracks = [];
  const window = new Target();
  const document = new Target();
  document.visibilityState = "visible";
  class Element {
    closest() { return this; }
    getBoundingClientRect() { return { x: 90, y: 90, width: 40, height: 30 }; }
  }
  class Input extends Element {}
  const button = new Element();
  const dispatch = (listener, message, sender = {}) => new Promise(resolve => {
    if (!listener || listener(message, sender, resolve) !== true) resolve(undefined);
  });
  const media = {
    getTracks: () => tracks,
    getVideoTracks: () => [tracks[0]],
    getAudioTracks: () => [tracks[1]],
  };
  for (let i = 0; i < 2; i++) {
    const track = new Target();
    track.readyState = "live";
    track.getSettings = () => ({ width: videoWidth, height: videoHeight });
    track.stop = () => { track.readyState = "ended"; };
    tracks.push(track);
  }
  class Recorder extends Target {
    state = "inactive";
    constructor(_stream, options) { super(); this.options = options; this.mimeType = options.mimeType; recorders.push(this); }
    start() {
      this.state = "recording";
      queueMicrotask(() => this.emit("start"));
    }
    stop() {
      this.state = "inactive";
      queueMicrotask(() => {
        this.emit("dataavailable", { data: new Blob(["encoded-media"]) });
        this.emit("stop");
      });
    }
  }
  runInNewContext(recorderBundle, {
    Blob, URL, crypto, console: { warn() {}, error() {} },
    __zipAdapter: files => {
      archiveNames = files.map(file => file.name.split("/").pop());
      archive = JSON.parse(files.find(file => file.name.endsWith("/pointer-events.json")).input);
      return { blob: async () => new Blob(["zip"]) };
    },
    navigator: { mediaDevices: { getUserMedia: async () => media } },
    MediaStream: class {}, MediaRecorder: Recorder,
    performance: { now: () => elapsed + 4_000, timeOrigin: 1_700_000_000_000 },
    chrome: { runtime: {
      onMessage: { addListener: listener => { recorderMessage = listener; } },
      sendMessage: message => dispatch(missingTracker ? undefined : trackerMessage,
        { ...message, target: "pointer-tracker" }),
    } },
  });
  const context = {
    AbortController, Element, HTMLInputElement: Input, window,
    innerWidth: viewportWidth, innerHeight: viewportHeight, devicePixelRatio: 2, scrollX: 0, scrollY: 0,
    document, getComputedStyle: () => ({ cursor: "pointer" }),
    console: { warn() {} },
    performance: { now: () => elapsed + trackerClock, timeOrigin: 1_700_000_004_000 - trackerClock + timeOriginSkew },
    setInterval: handler => { intervals.add(handler); return handler; },
    clearInterval: handler => intervals.delete(handler),
    chrome: { runtime: {
      onMessage: { addListener: listener => { trackerMessage = listener; } },
      sendMessage: message => rejectEvents || dropEvents ? Promise.resolve({ accepted: !rejectEvents })
        : dispatch(recorderMessage, message, { tab: { id: 7 }, frameId: 0 }),
    } },
  };
  runInNewContext(trackerSource, context);
  return {
    tracks, intervals, recorders, archiveNames: () => archiveNames,
    start: () => dispatch(recorderMessage, { target: "recorder", type: "start", tabId: 7, streamId: "test" }),
    stop: () => dispatch(recorderMessage, { target: "recorder", type: "stop" }),
    status: () => dispatch(recorderMessage, { target: "recorder", type: "status" }),
    event(type, t, data = {}) {
      elapsed = t;
      window.emit(type, {
        isTrusted: true, timeStamp: elapsed + trackerClock, clientX: 100, clientY: 100,
        button: 0, detail: 1, composedPath: () => [button], ...data,
      });
    },
    advance(t) { elapsed = t; },
    setVisibility(state, t) {
      elapsed = t;
      document.visibilityState = state;
      document.emit("visibilitychange", { isTrusted: true, timeStamp: elapsed + trackerClock });
    },
    async save() {
      const saved = await dispatch(recorderMessage, { target: "recorder", type: "prepare-save" });
      URL.revokeObjectURL(saved.url);
      return archive;
    },
  };
}

test("aligns independent clocks, flushes the last batch, and preserves click/hover zoom actions", async () => {
  for (const timeOriginSkew of [-3_600_000, 3_600_000]) {
    const capture = harness({ timeOriginSkew });
    assert.equal((await capture.start()).state, "recording");
    capture.event("click", 1_000);
    capture.event("pointermove", 2_000, { clientX: 500, clientY: 500 });
    capture.event("pointermove", 2_800, { clientX: 800, clientY: 500 });
    capture.advance(3_000);
    await capture.stop();
    const log = await capture.save();
    assert.equal(log.incomplete, false);
    assert.deepEqual(log.events.map(({ type, t }) => [type, t]), [
      ["viewport", 0], ["click", 1_000], ["pointermove", 2_000], ["pointermove", 2_800],
    ]);
    const transcript = {
      segments: [{
        id: 1, startMs: 1_000, endMs: 3_000,
        words: [{ text: "Report", startMs: 1_100, endMs: 2_500 }],
      }],
    };
    const actions = buildGroups(log, transcript, 10_000).groups.flatMap((group) => group.actions);
    assert.deepEqual(actions.map(({ type }) => type), ["click", "hover"]);
    assert.equal(capture.intervals.size, 0);
    assert.ok(capture.tracks.every(track => track.readyState === "ended"));
  }
});

test("records one high-bitrate H.264 WebM so audio and video share a clock", async () => {
  const capture = harness();
  await capture.start();
  capture.advance(100);
  await capture.stop();
  await capture.save();
  assert.equal(capture.recorders.length, 1);
  assert.equal(capture.recorders[0].options.mimeType, "video/webm;codecs=h264,opus");
  assert.ok(capture.recorders[0].options.videoBitsPerSecond >= 10_000_000);
  assert.deepEqual([...capture.archiveNames()], ["recording.webm", "pointer-events.json"]);
});

test("missing, rejected, or falsely acknowledged capture fails Start and releases media", async () => {
  for (const options of [{ missingTracker: true }, { rejectEvents: true }, { dropEvents: true }]) {
    const capture = harness(options);
    const result = await capture.start();
    assert.match(result.error, /Could not start pointer capture/);
    assert.equal((await capture.status()).state, "ready");
    assert.equal((await capture.save()), undefined);
    assert.ok(capture.tracks.every(track => track.readyState === "ended"));
    assert.equal(capture.intervals.size, 0);
  }
});

test("fails with a visible error when capture dimensions are unavailable", async () => {
  const capture = harness({ videoWidth: 0 });
  assert.match((await capture.start()).error, /video dimensions/);
  assert.match((await capture.status()).error, /video dimensions/);
  assert.ok(capture.tracks.every(track => track.readyState === "ended"));
});

test("navigation preserves available events and saves an actionable incomplete reason", async () => {
  const capture = harness();
  await capture.start();
  capture.event("click", 100);
  capture.event("pagehide", 200);
  capture.advance(300);
  await capture.stop();
  assert.match((await capture.status()).error, /navigated or closed/);
  const log = await capture.save();
  assert.equal(log.incomplete, true);
  assert.match(log.errors.join(" "), /navigated or closed/);
  assert.ok(log.events.some(event => event.type === "click"));
  assert.equal(capture.intervals.size, 0);
});

test("records keyboard clicks by target geometry without moving the cursor to zero", async () => {
  const capture = harness();
  await capture.start();
  capture.event("click", 1_200, { detail: 0, pointerType: "" });
  capture.advance(1_300);
  await capture.stop();
  const log = await capture.save();
  const click = log.events.find(event => event.type === "click");
  assert.equal(click.input, "keyboard");
  assert.equal("x" in click, false);
  assert.equal("y" in click, false);
  assert.deepEqual(buildGroups(log, {
    segments: [{ id: 1, startMs: 1_000, endMs: 2_000, words: [{ text: "Open", startMs: 1_000, endMs: 1_500 }] }],
  }, 3_000).groups.flatMap((group) => group.actions.map(({ type }) => type)), ["click"]);
});

test("hides cursor tracking while the tab is backgrounded and resumes on fresh pointer input", async () => {
  const capture = harness();
  await capture.start();
  capture.event("pointermove", 100, { clientX: 200, clientY: 300 });
  capture.setVisibility("hidden", 200);
  capture.setVisibility("visible", 500);
  capture.event("pointermove", 600, { clientX: 400, clientY: 500 });
  capture.advance(700);
  await capture.stop();
  const log = await capture.save();
  assert.deepEqual(log.events.filter(({ type }) => ["leave", "viewport"].includes(type))
    .map(({ type, t }) => [type, t]), [["viewport", 0], ["leave", 200], ["viewport", 500]]);
  const { samples } = readCursor(log, 1_000);
  assert.equal(samples.find(sample => sample.t === 200)?.visible, false);
  assert.equal(samples.find(sample => sample.t === 600)?.visible, true);
});

test("records the page-content bounds in a letterboxed tab-capture frame", async () => {
  const capture = harness({
    videoWidth: 3_456, videoHeight: 2_234, viewportWidth: 1_728, viewportHeight: 912,
  });
  await capture.start();
  capture.advance(100);
  await capture.stop();
  const log = await capture.save();
  const viewport = log.events.find(event => event.type === "viewport");
  const contentHeight = (3_456 / 2_234) / (1_728 / 912);
  assert.deepEqual(viewport.videoRect, [0, (1 - contentHeight) / 2, 1, contentHeight]);
});

test("keeps cursor samples during a drag while suppressing a zoom for the drag-release click", async () => {
  const capture = harness();
  await capture.start();
  capture.event("pointerdown", 100, { clientX: 100, clientY: 100 });
  capture.event("pointermove", 300, { clientX: 300, clientY: 100 });
  capture.event("pointerup", 400, { clientX: 300, clientY: 100 });
  capture.event("click", 400, { clientX: 300, clientY: 100 });
  capture.advance(500);
  await capture.stop();
  const log = await capture.save();
  assert.ok(log.events.some(event => event.type === "pointermove" && event.x === 300));
  assert.deepEqual(buildGroups(log, { segments: [] }, 10_000).groups, []);
});
