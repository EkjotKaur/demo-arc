// Check the local editor server without opening a browser or rendering real video.
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { progressLine, startEditorServer, type Render } from "./editor-server.ts";
import { exportFileName, narrationSignature, projectVariables, readSettings, recordingName, type EditorProject } from "./project.ts";

const project: EditorProject = {
  width: 640, height: 360, durationMs: 3_000, audioStartMs: 0, audioTrimMs: 0, audioDurationMs: 3_000,
  zooms: [{ id: 4, candidateId: 4, startMs: 200, endMs: 1_400, actionMs: 600, scale: 5 / 3,
    focus: [{ t: 600, x: 0.5, y: 0.4 }], crop: [0.2, 0.1, 0.6, 0.6] }],
  captions: [{ startMs: 250, endMs: 1_250, text: "Review <b>this</b>." }], cursor: [], warnings: [],
};

function raw(url: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolveRequest, reject) => {
    request(url, { headers }, (response) => {
      let body = "";
      response.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; }).on("end", () =>
        resolveRequest({ status: response.statusCode ?? 0, body }));
    }).on("error", reject).end();
  });
}

test("validates editor settings and names projects after their recording", () => {
  const variables = projectVariables(project);
  assert.deepEqual(readSettings(variables, { zoom4: false }), {
    zoomStyle: "Smooth", zoom4: false, captionsEnabled: false, captionStyle: "Clean", captionPosition: "Bottom",
    captionAnimation: "None", captionSize: 4.2, captionColor: "#ffffff", captionBackground: "#101218",
  });
  assert.throws(() => readSettings(variables, { zoomStyle: "Spin" }), /Zoom animation/);
  assert.throws(() => readSettings(variables, { zoom4: "yes" }), /Invalid value/);
  assert.throws(() => readSettings(variables, { title: "x" }), /Unknown editor setting: title/);
  assert.throws(() => readSettings(variables, []), /JSON object/);
  assert.throws(() => readSettings(variables, { captionSize: 99 }), /Font size/);
  assert.throws(() => readSettings(variables, { captionColor: "red;display:none" }), /Text color/);
  assert.equal(recordingName("/Users/me/Downloads/demo-arc-2026-12-08/step-5-editor"), "demo-arc-2026-12-08");
  assert.equal(recordingName("/tmp/my review/"), "my review");
  assert.equal(exportFileName("my review: final?"), "my-review-final-.mp4");
  assert.equal(exportFileName("..."), "demo-arc.mp4");
  assert.equal(progressLine("\x1b[32m██████░░  90%  Encoding frame 2107/2121\x1b[0m"), "90%  Encoding frame 2107/2121");
  assert.equal(progressLine('@hf-progress {"pct":90}'), undefined);
  assert.equal(progressLine("Keep editing by chatting with Framey → https://hyperframes.studio/x"), undefined);
});

test("serves the editor and media locally, saves settings, and exports with the saved values", async () => {
  const recording = await mkdtemp(join(tmpdir(), "demo-arc-editor-server-"));
  const path = join(recording, "step-5-editor");
  const media = Buffer.from("0123456789");
  let rendered: { variables: unknown; output: string } | undefined;
  const render: Render = async (_project, variablesFile, output, onLog) => {
    rendered = { variables: JSON.parse(await readFile(variablesFile, "utf8")), output };
    onLog("frame 1 of 1");
    await writeFile(output, "video");
  };
  await mkdir(join(path, "assets"), { recursive: true });
  await writeFile(join(path, "project.json"), JSON.stringify(project));
  await writeFile(join(path, "assets", "screen.mp4"), media);
  const editor = await startEditorServer(path, { render });
  const origin = editor.url.slice(0, -1);
  const json = (method: string, route: string, body?: unknown) => fetch(`${origin}${route}`, {
    method, headers: { origin, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    const page = await (await fetch(editor.url)).text();
    assert.match(page, /<title>DemoArc · demo-arc-editor-server-/u);
    assert.doesNotMatch(page, /HyperFrames/u);
    const preview = await (await fetch(`${origin}/project/index.html`)).text();
    assert.match(preview, /window\.__demoArc/u);
    assert.ok(preview.includes("Review &lt;b&gt;this&lt;/b&gt;."));

    const range = await fetch(`${origin}/project/assets/screen.mp4`, { headers: { range: "bytes=2-5" } });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get("content-range"), "bytes 2-5/10");
    assert.equal(await range.text(), "2345");
    assert.equal((await fetch(`${origin}/project/assets/screen.mp4`, { headers: { range: "bytes=-3" } })).headers.get("content-range"), "bytes 7-9/10");
    assert.equal((await fetch(`${origin}/project/assets/screen.mp4`, { headers: { range: "bytes=20-" } })).status, 416);
    assert.equal((await fetch(`${origin}/project/project.json`)).status, 404);
    assert.equal((await fetch(`${origin}/project/assets/../project.json`)).status, 404);
    assert.equal((await raw(`${origin}/api/state`, { host: "attacker.example" })).status, 403);

    assert.equal((await (await fetch(`${origin}/api/state`)).json()).exportFile, `${recordingName(recording)}.mp4`);
    const crossSite = await fetch(`${origin}/api/apply`, {
      method: "PUT", headers: { origin: "https://attacker.example", "content-type": "application/json" }, body: "{}",
    });
    assert.equal(crossSite.status, 403);
    const draft = { revision: 0, captions: project.captions, zooms: project.zooms, values: { zoom4: false, captionsEnabled: true } };
    assert.equal((await json("PUT", "/api/apply", { ...draft, values: { zoomStyle: "Spin" } })).status, 400);
    await assert.rejects(() => readFile(join(path, ".hyperframes", "render-variables.json")), { code: "ENOENT" });
    const saved = await json("PUT", "/api/apply", draft);
    assert.equal(saved.status, 200);
    const values = JSON.parse(await readFile(join(path, ".hyperframes", "render-variables.json"), "utf8"));
    assert.equal(values.zoom4, false);
    assert.equal(values.captionStyle, "Clean");

    assert.equal((await json("PUT", "/api/apply", draft)).status, 409);
    const next = { ...draft, revision: 1, captions: [{ ...project.captions[0], text: " Check   <i>this</i> " }] };
    assert.equal((await json("PUT", "/api/apply", { ...next, captions: [{ ...next.captions[0], endMs: 9_000 }] })).status, 400);
    assert.equal((await json("PUT", "/api/apply", { ...next, captions: [{ ...next.captions[0], text: "" }] })).status, 400);
    const edited = await json("PUT", "/api/apply", next);
    assert.deepEqual((await edited.json()).project.captions[0], { startMs: 250, endMs: 1_250, text: "Check <i>this</i>", originalText: "Review <b>this</b>." });
    assert.ok((await readFile(join(path, "index.html"), "utf8")).includes("Check &lt;i&gt;this&lt;/i&gt;"));
    assert.ok((await (await fetch(`${origin}/project/index.html`)).text()).includes("Check &lt;i&gt;this&lt;/i&gt;"));
    assert.equal(JSON.parse(await readFile(join(path, "project.json"), "utf8")).captions[0].originalText, "Review <b>this</b>.");
    const restored = await (await json("PUT", "/api/apply", { ...draft, revision: 2 })).json();
    assert.equal(restored.project.captions[0].originalText, undefined);
    assert.equal((await (await fetch(`${origin}/api/state`)).json()).project.captions[0].text, "Review <b>this</b>.");

    assert.equal((await json("POST", "/api/export")).status, 202);
    let state = await (await fetch(`${origin}/api/export`)).json();
    for (let i = 0; state.state === "running" && i < 50; i++) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      state = await (await fetch(`${origin}/api/export`)).json();
    }
    const output = join(path, `${recordingName(recording)}.mp4`);
    assert.deepEqual(state, { state: "done", log: ["frame 1 of 1"], output });
    assert.deepEqual(rendered?.variables, values);
    assert.equal(await readFile(output, "utf8"), "video");
    assert.ok(!(await readdir(path)).some((name) => name.startsWith(".export-")));
    assert.ok(!(await readdir(join(path, ".hyperframes"))).some((name) => name.startsWith("export-")));
  } finally {
    await editor.close();
    await rm(recording, { recursive: true, force: true });
  }
});

test("opens and applies edits to projects prepared before audio offsets and effect crops were saved", async () => {
  const path = await mkdtemp(join(tmpdir(), "demo-arc-legacy-editor-"));
  const zoom = {
    ...project.zooms[0], candidateId: undefined, crop: undefined, scale: 2,
    focus: [{ t: 600, x: 0.375, y: 0.625 }, { t: 1_000, x: 0.5, y: 0.625 }],
  };
  const legacy = JSON.stringify({ ...project, audioStartMs: undefined, audioTrimMs: undefined, zooms: [zoom] });
  const projectFile = join(path, "project.json");
  let editor: Awaited<ReturnType<typeof startEditorServer>> | undefined;
  try {
    await writeFile(projectFile, legacy);
    editor = await startEditorServer(path);
    const origin = new URL(editor.url).origin;
    const state = await (await fetch(`${origin}/api/state`)).json();
    assert.equal(state.project.audioStartMs, 0);
    assert.equal(state.project.audioTrimMs, 0);
    assert.equal(state.project.zooms[0].candidateId, zoom.id);
    assert.deepEqual(state.project.zooms[0].crop, [0.125, 0.375, 0.5, 0.5]);
    assert.equal(await readFile(projectFile, "utf8"), legacy);

    const applied = await fetch(`${origin}/api/apply`, {
      method: "PUT", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ revision: 0, captions: [{ ...project.captions[0], text: "Edited caption." }],
        zooms: state.project.zooms, values: { captionsEnabled: true } }),
    });
    const saved = await applied.json();
    assert.equal(applied.status, 200, JSON.stringify(saved));
    assert.equal(saved.project.captions[0].text, "Edited caption.");
    assert.deepEqual(saved.project.zooms[0].focus, zoom.focus);
    assert.deepEqual(JSON.parse(await readFile(projectFile, "utf8")), saved.project);
  } finally {
    await editor?.close();
    await rm(path, { recursive: true, force: true });
  }
});

test("regeneration is explicit, excludes apply/export, publishes versioned audio, and survives restart", async () => {
  const recording = await mkdtemp(join(tmpdir(), "demo-arc-voice-server-"));
  const path = join(recording, "step-5-editor");
  await mkdir(join(path, "assets"), { recursive: true });
  await writeFile(join(path, "project.json"), JSON.stringify(project));
  await writeFile(join(path, "assets", "voiceover.wav"), "original audio");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let fail = false;
  let calls = 0;
  let editor = await startEditorServer(path, { regenerate: async (input, output, log) => {
    calls++;
    log("Generating caption 1");
    await gate;
    await writeFile(output, "regenerated audio");
    if (fail) throw new Error("Caption 1: shorten this line");
    return { ...input, voiceSignature: narrationSignature(input) };
  } });
  let origin = editor.url.slice(0, -1);
  const json = (method: string, route: string, body?: unknown) => fetch(`${origin}${route}`, {
    method, headers: { origin, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const draft = { revision: 0, captions: [{ ...project.captions[0], text: "New words" }],
    zooms: [{ ...project.zooms[0], kind: "Spotlight", transitionMs: 200 }], values: { captionsEnabled: true } };
  try {
    const applied = await (await json("PUT", "/api/apply", draft)).json();
    assert.equal(applied.voiceDirty, true);
    assert.equal(calls, 0);
    assert.equal((await json("POST", "/api/voice")).status, 202);
    assert.equal((await json("POST", "/api/voice")).status, 409);
    assert.equal((await json("POST", "/api/export")).status, 409);
    assert.equal((await json("PUT", "/api/apply", { ...draft, revision: 1 })).status, 409);
    assert.equal(await readFile(join(path, "assets", "voiceover.wav"), "utf8"), "original audio");
    release();
    let state;
    for (let i = 0; i < 50; i++) {
      state = await (await fetch(`${origin}/api/state`)).json();
      if (state.voice.state !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(state.voice.state, "done");
    assert.equal(state.voiceDirty, false);
    const audioFile = state.project.audioFile;
    assert.match(audioFile, /^voice-[\da-f-]+\.wav$/u);
    assert.equal(await (await fetch(`${origin}/project/assets/${audioFile}`)).text(), "regenerated audio");
    assert.ok((await readFile(join(path, "index.html"), "utf8")).includes(`assets/${audioFile}`));
    fail = true;
    assert.equal((await json("POST", "/api/voice")).status, 202);
    for (let i = 0; i < 50; i++) {
      state = await (await fetch(`${origin}/api/state`)).json();
      if (state.voice.state !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(state.voice.state, "failed");
    assert.match(state.voice.error, /shorten this line/u);
    assert.equal(state.project.audioFile, audioFile);
    assert.deepEqual((await readdir(join(path, "assets"))).sort(), [audioFile, "voiceover.wav"].sort());
    await editor.close();
    editor = await startEditorServer(path);
    origin = editor.url.slice(0, -1);
    state = await (await fetch(`${origin}/api/state`)).json();
    assert.equal(state.project.captions[0].text, "New words");
    assert.equal(state.project.zooms[0].kind, "Spotlight");
    assert.equal(state.values.captionsEnabled, true);
    assert.equal(state.voiceDirty, false);
  } finally {
    release();
    await editor.close();
    await rm(recording, { recursive: true, force: true });
  }
});

test("reports export failures without leaving partial files", async () => {
  const recording = await mkdtemp(join(tmpdir(), "demo-arc-editor-fail-"));
  const path = join(recording, "step-5-editor");
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "project.json"), JSON.stringify(project));
  const editor = await startEditorServer(path, {
    render: async (_project, _variables, output) => {
      await writeFile(output, "partial");
      throw new Error("Chrome crashed");
    },
  });
  const origin = editor.url.slice(0, -1);
  try {
    assert.equal((await fetch(`${origin}/api/export`, { method: "POST", headers: { origin } })).status, 202);
    let state = await (await fetch(`${origin}/api/export`)).json();
    for (let i = 0; state.state === "running" && i < 50; i++) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      state = await (await fetch(`${origin}/api/export`)).json();
    }
    assert.equal(state.state, "failed");
    assert.equal(state.error, "Chrome crashed");
    assert.deepEqual((await readdir(path)).filter((name) => name.endsWith(".mp4")), []);
  } finally {
    await editor.close();
    await rm(recording, { recursive: true, force: true });
  }
});
