import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { loadStoryInput, prepareStoryInput } from "./prepare-input.ts";

function artifacts() {
  const transcript = {
    timeUnit: "ms", timeOrigin: "recording", durationMs: 5_000, model: "offline",
    segments: [
      { id: 4, startMs: 500, endMs: 1_500, text: "Open the design.",
        words: [{ text: "Open", startMs: 500, endMs: 700 }] },
      { id: 9, startMs: 2_000, endMs: 4_000, text: "Change the heading.", words: [] },
    ],
  };
  const script = {
    ...transcript,
    segments: transcript.segments.map(({ words, ...segment }) => ({
      ...segment, originalText: segment.text, zoomIds: [segment.id + 10],
    })),
  };
  return { transcript, script };
}

test("prepares unchanged nonsequential IDs and recording slots, with optional supplied context only", () => {
  const { transcript, script } = artifacts();
  const original = structuredClone({ transcript, script });
  const prepared = prepareStoryInput("example", transcript, script);
  assert.deepEqual(prepared.input, { recordingId: "example", transcript, script });
  assert.ok(!("briefing" in prepared.input));
  assert.match(prepared.warnings[0], /identity is unverified/);
  assert.deepEqual(prepareStoryInput("example", transcript, script, {
    product: "Example", audience: "Designers", userGoal: "Edit a heading.",
    problem: "Outdated wording.", character: "A fictional designer.",
  }).input.briefing, {
    product: "Example", audience: "Designers", userGoal: "Edit a heading.",
    problem: "Outdated wording.", character: "A fictional designer.",
  });
  assert.deepEqual({ transcript, script }, original);
});

test("rejects malformed artifact headers and empty input instead of preparing a story", () => {
  for (const invalid of [
    null, [], {}, { timeUnit: "s" }, { timeOrigin: "narration" },
    { durationMs: -1 }, { durationMs: 0 }, { durationMs: 1.5 },
    { durationMs: Number.MAX_SAFE_INTEGER + 1 }, { durationMs: NaN },
    { model: " " }, { segments: [] }, { segments: {} },
  ]) {
    const { transcript, script } = artifacts();
    const value = invalid === null || Array.isArray(invalid) || Object.keys(invalid).length === 0
      ? invalid : { ...transcript, ...invalid };
    assert.throws(() => prepareStoryInput("example", value, script), /Step 1/);
    const scriptValue = value === invalid ? invalid : { ...script, ...invalid };
    assert.throws(() => prepareStoryInput("example", transcript, scriptValue), /Step 3/);
  }
  const { transcript, script } = artifacts();
  assert.throws(() => prepareStoryInput(" ", transcript, script), /recording ID/);
});

test("rejects invalid IDs, text, unsorted/overlapping slots and out-of-bounds timing in either artifact", () => {
  for (const change of [
    { id: 0 }, { id: -1 }, { id: 1.1 }, { id: Number.MAX_SAFE_INTEGER + 1 },
    { text: "" }, { text: null }, { startMs: -1 }, { startMs: 500.5 },
    { startMs: Infinity }, { endMs: 500 }, { endMs: 5_001 },
  ]) {
    const { transcript, script } = artifacts();
    const badTranscript = { ...transcript, segments: [{ ...transcript.segments[0], ...change }] };
    const badScript = { ...script, segments: [{ ...script.segments[0], ...change }] };
    assert.throws(() => prepareStoryInput("example", badTranscript, script), /Invalid Step 1/);
    assert.throws(() => prepareStoryInput("example", transcript, badScript), /Invalid Step 3/);
  }
  for (const target of ["transcript", "script"] as const) {
    for (const kind of ["duplicate", "overlap", "reverse", "null"] as const) {
      const { transcript, script } = artifacts();
      const artifact = target === "transcript" ? transcript : script;
      const [first, second] = artifact.segments;
      const segments = kind === "duplicate" ? [first, { ...second, id: first.id }]
        : kind === "overlap" ? [first, { ...second, startMs: 1_000 }]
        : kind === "reverse" ? [second, first] : [null];
      assert.throws(() => prepareStoryInput("example",
        target === "transcript" ? { ...transcript, segments } : transcript,
        target === "script" ? { ...script, segments } : script), /Invalid Step [13]/);
    }
  }
});

test("validates nested words, original text, zoom IDs and optional briefing fields", () => {
  for (const words of [
    null, {}, [null], [{ text: "", startMs: 500, endMs: 700 }],
    [{ text: "Open", startMs: 499, endMs: 700 }],
    [{ text: "Open", startMs: 500, endMs: 1_501 }],
    [{ text: "Open", startMs: 600, endMs: 599 }],
    [{ text: "Open", startMs: 500.1, endMs: 700 }],
    [{ text: "Open", startMs: 500, endMs: 800 }, { text: "the", startMs: 700, endMs: 900 }],
  ]) {
    const { transcript, script } = artifacts();
    assert.throws(() => prepareStoryInput("example", {
      ...transcript, segments: [{ ...transcript.segments[0], words }, transcript.segments[1]],
    }, script), /Step 1.*(words|word)/);
  }
  for (const change of [
    { originalText: "" }, { originalText: "Different recording." }, { originalText: null },
    { zoomIds: null }, { zoomIds: [0] }, { zoomIds: [1, 1] },
    { zoomIds: ["12"] }, { zoomIds: [1.5] },
  ]) {
    const { transcript, script } = artifacts();
    assert.throws(() => prepareStoryInput("example", transcript, {
      ...script, segments: [{ ...script.segments[0], ...change }, script.segments[1]],
    }), /Step 3/);
  }
  const { transcript, script } = artifacts();
  for (const briefing of [null, [], "notes", { product: "" }, { audience: 42 }, { goal: "Edit" }]) {
    assert.throws(() => prepareStoryInput("example", transcript, script, briefing), /briefing/);
  }
  assert.deepEqual(prepareStoryInput("example", transcript, script, {}).input.briefing, {});
});

test("rejects mismatched duration, count, IDs and slots even when both artifacts are individually valid", () => {
  const { transcript, script } = artifacts();
  const first = script.segments[0];
  for (const mismatch of [
    { ...script, durationMs: 6_000 },
    { ...script, segments: [first] },
    { ...script, segments: [{ ...first, id: 2 }, script.segments[1]] },
    { ...script, segments: [{ ...first, startMs: 501 }, script.segments[1]] },
    { ...script, segments: [{ ...first, endMs: 1_499 }, script.segments[1]] },
  ]) {
    assert.throws(() => prepareStoryInput("example", transcript, mismatch), /differ|does not match/);
  }
});

test("loads fixed same-folder paths read-only, with explicit briefing and clear missing/invalid file errors", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "demo-arc-story-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const transcriptPath = join(folder, "step-1-transcribe", "transcript.json");
  const scriptPath = join(folder, "step-3-rewrite-script", "script.json");
  const briefingPath = join(folder, "briefing.json");
  const { transcript, script } = artifacts();
  await assert.rejects(loadStoryInput(folder), /Missing Step [13].*(transcript|script)/);
  await mkdir(join(folder, "step-1-transcribe"));
  await writeFile(transcriptPath, JSON.stringify(transcript));
  await assert.rejects(loadStoryInput(folder), /Missing Step 3 script/);
  await mkdir(join(folder, "step-3-rewrite-script"));
  await writeFile(scriptPath, JSON.stringify(script));
  const before = await Promise.all([readFile(transcriptPath, "utf8"), readFile(scriptPath, "utf8")]);
  const loaded = await loadStoryInput(folder);
  assert.equal(loaded.input.recordingId, basename(folder));
  assert.deepEqual(loaded.input.transcript, transcript);
  assert.deepEqual(loaded.input.script, script);
  await assert.rejects(loadStoryInput(folder, { briefingPath }), /Missing story briefing/);
  await writeFile(briefingPath, JSON.stringify({ userGoal: "Edit a heading." }));
  assert.deepEqual((await loadStoryInput(folder, { briefingPath })).input.briefing, { userGoal: "Edit a heading." });
  await writeFile(briefingPath, JSON.stringify({ product: 12 }));
  await assert.rejects(loadStoryInput(folder, { briefingPath }), /briefing product/);
  assert.deepEqual(await Promise.all([readFile(transcriptPath, "utf8"), readFile(scriptPath, "utf8")]), before);
  assert.deepEqual((await readdir(folder)).sort(), ["briefing.json", "step-1-transcribe", "step-3-rewrite-script"]);
  for (const [path, label] of [[transcriptPath, "Step 1 transcript"], [scriptPath, "Step 3 script"], [briefingPath, "story briefing"]]) {
    const saved = await readFile(path, "utf8");
    await writeFile(path, "{");
    await assert.rejects(loadStoryInput(folder, { briefingPath }), new RegExp(`Invalid JSON in ${label}`));
    await writeFile(path, saved);
  }
});
