import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareEditor } from "../step-5-prepare-editor/prepare-editor.ts";
import { startEditorServer } from "../step-5-prepare-editor/editor-server.ts";
import { loadStoryTimelineInput } from "../step-5-prepare-editor/story-input.ts";
import { formatTranscript } from "../step-1-transcribe/transcribe.ts";
import { applyRewrites, prepareSegments } from "../step-3-rewrite-script/rewrite-script.ts";
import type { Story } from "./contract.ts";
import { createStoryClips } from "./create-clips.ts";
import { createStorySceneManifest, verifyStorySceneManifest } from "./create-manifest.ts";
import { createStoryStills } from "./create-stills.ts";
import { createStory, runStoryCommand } from "./create-story.ts";
import { loadSavedStory } from "./load-saved-story.ts";
import { readStoryStills } from "./still-index.ts";

async function fixture(t: TestContext, recordingName = "recording") {
  const root = await mkdtemp(join(tmpdir(), "demo-arc-story-command-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, recordingName);
  await mkdir(join(folder, "step-1-transcribe"), { recursive: true });
  await mkdir(join(folder, "step-3-rewrite-script"));
  const transcript = formatTranscript(3_000, {
    sentences: [{ start: 500, end: 2_500, text: "Open Reports.", words: [], confidence: 1, speaker: null }],
  });
  const { prepared } = prepareSegments(transcript, {
    timeUnit: "ms", timeOrigin: "recording", zooms: [{ id: 2, segmentId: 1, actionMs: 900 }],
  });
  const script = {
    timeUnit: "ms", timeOrigin: "recording", durationMs: transcript.durationMs, model: "offline",
    segments: applyRewrites(prepared, { rewrites: [{ segmentId: 1, text: "Open the Reports page." }] }),
  };
  const transcriptPath = join(folder, "step-1-transcribe", "transcript.json");
  const scriptPath = join(folder, "step-3-rewrite-script", "script.json");
  await writeFile(transcriptPath, JSON.stringify(transcript));
  await writeFile(scriptPath, JSON.stringify(script));
  const story: Story = {
    version: 1, recordingId: basename(folder),
    context: {
      product: null, audience: null, userGoal: null, problem: null,
      demonstratedSolution: null, supportedOutcome: null,
    },
    unresolvedContext: [
      { field: "product", question: "Which product is demonstrated?" },
      { field: "audience", question: "Who is the audience?" },
      { field: "userGoal", question: "What is the user's goal?" },
      { field: "problem", question: "What problem motivates the task?" },
      { field: "demonstratedSolution", question: "What solution does the action demonstrate?" },
      { field: "supportedOutcome", question: "What outcome is actually shown?" },
      { field: "character", question: "Confirm this illustrative fictional persona?" },
    ],
    character: {
      name: { kind: "fictional", text: "Alex" },
      role: { kind: "fictional", text: "An illustrative software user." },
      appearance: { kind: "fictional", text: "Green shirt, silver laptop." },
      situation: { kind: "fictional", text: "Exploring a task at a desk." },
    },
    scenes: {
      intro: [{
        id: "intro-1", narration: [{ kind: "fictional", text: "Alex pauses at the laptop, unsure of the next step." }],
        overlayText: [], visualDescription: "Alex and the laptop at a desk; no UI claims.",
      }],
      outro: [{
        id: "outro-1",
        narration: [{
          kind: "supplied", text: "The recording describes opening Reports.",
          sources: [{
            kind: "segment", artifact: "transcript", segmentId: 1,
            timeUnit: "ms", timeOrigin: "recording", startMs: 500, endMs: 2_500,
          }],
        }],
        overlayText: [], visualDescription: "The same Alex and laptop, now attentive; no implied result.",
      }],
    },
  };
  const outputDir = join(folder, "story");
  return { root, folder, transcriptPath, scriptPath, story, outputDir, output: join(outputDir, "story.json") };
}

const completion = (story: unknown) =>
  Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(story) } }] });

test("saves only the validated story with a final newline, preserving inputs and cleaning scratch files", async (t) => {
  const { folder, transcriptPath, scriptPath, story, outputDir, output } = await fixture(t);
  const before = await Promise.all([readFile(transcriptPath, "utf8"), readFile(scriptPath, "utf8")]);
  const request = t.mock.fn<typeof fetch>(async () => completion(story));
  const result = await createStory(folder, "offline-test-key", {}, request);
  assert.equal(result.output, output);
  assert.equal(await readFile(output, "utf8"), `${JSON.stringify(story, null, 2)}\n`);
  assert.deepEqual(await readdir(outputDir), ["story.json"]);
  assert.deepEqual(await Promise.all([readFile(transcriptPath, "utf8"), readFile(scriptPath, "utf8")]), before);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(result.warnings.filter((warning) => warning.includes("Recording identity")).length, 1);
  assert.equal(result.warnings.filter((warning) => warning.includes("Draft requires human review")).length, 1);
});

test("loads a v1 story written by createStory without rereading the source artifacts", async (t) => {
  const { folder, transcriptPath, scriptPath, story, outputDir, output } = await fixture(t);
  const briefingPath = join(folder, "briefing.json");
  await writeFile(briefingPath, JSON.stringify({ userGoal: "Open Reports." }));
  const intro = story.scenes.intro[0];
  intro.id = "../intro custom ID";
  intro.narration.push({
    kind: "supplied", text: "Alex wants to open Reports.", sources: [{ kind: "briefing", field: "userGoal" }],
  });
  intro.overlayText.push({ kind: "fictional", text: "Alex's next step" });
  story.scenes.intro.push({ ...intro, id: "intro-followup", overlayText: [] });
  await createStory(folder, "offline-test-key", { briefingPath }, async () => completion(story));
  const written = await readFile(output, "utf8");
  await Promise.all([rm(transcriptPath), rm(scriptPath), rm(briefingPath)]);

  const loaded = await loadSavedStory(folder);
  assert.deepEqual(loaded, story);
  assert.equal(loaded.context.supportedOutcome, null);
  assert.ok(loaded.unresolvedContext.some(({ field }) => field === "supportedOutcome"));
  assert.equal(await readFile(output, "utf8"), written);
  assert.deepEqual(await readdir(outputDir), ["story.json"]);
});

test("loads a reviewed overlay edit and preserves an optional local reference without opening it", async (t) => {
  const { folder, story, output } = await fixture(t);
  await createStory(folder, "offline-test-key", {}, async () => completion(story));
  story.character.referenceImage = { kind: "local", path: "not-created/reference.png" };
  story.scenes.intro[0].overlayText = [{ kind: "fictional", text: "Alex reviews the next step" }];
  await writeFile(output, JSON.stringify(story));
  assert.deepEqual(await loadSavedStory(folder), story);
});

test("reports missing, malformed and contract-invalid saved stories with their path", async (t) => {
  const { folder, story, outputDir, output } = await fixture(t);
  const reject = async (pattern: RegExp) => {
    await assert.rejects(loadSavedStory(folder), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, pattern);
      assert.ok(error.message.includes(output));
      return true;
    });
  };
  await reject(/Missing saved story/);
  await mkdir(outputDir);
  await writeFile(output, "{");
  await reject(/Invalid JSON in saved story/);

  const outro = story.scenes.outro[0];
  const source = {
    kind: "segment", artifact: "transcript", segmentId: 7,
    timeUnit: "ms", timeOrigin: "recording", startMs: 2_500, endMs: 500,
  };
  for (const [invalid, reason] of [
    [{ ...story, version: 2 }, /version or recordingId/],
    [{ ...story, recordingId: "another-recording" }, /version or recordingId/],
    [{ ...story, scenes: { ...story.scenes, outro: [{ ...outro, id: story.scenes.intro[0].id }] } }, /duplicate/],
    [{ ...story, scenes: { ...story.scenes, outro: [{ ...outro, narration: [] }] } }, /nonempty narration/],
    [{
      ...story, scenes: {
        ...story.scenes, outro: [{
          ...outro, narration: [{ kind: "supplied", text: "Open Reports.", sources: [source] }],
        }],
      },
    }, /segment reference ID or recording slot/],
    [{
      ...story, unresolvedContext: story.unresolvedContext.filter(({ field }) => field !== "supportedOutcome"),
    }, /requires unresolved questions/],
    [{
      ...story, character: { ...story.character, referenceImage: { kind: "local", path: " " } },
    }, /referenceImage path/],
  ] as const) {
    await writeFile(output, JSON.stringify(invalid));
    await reject(reason);
  }
});

test("generates deterministic standalone stills with one canonical reference and separate editable text", async (t) => {
  const { folder, story, output } = await fixture(t);
  const intro = story.scenes.intro[0];
  intro.id = "../../outside";
  intro.visualDescription = "At the desk <script>raw description</script>";
  intro.overlayText = [{ kind: "fictional", text: "A separately editable caption" }];
  story.scenes.intro.push({ ...intro, id: "follow-up", visualDescription: "Alex sits outside in a garden." });
  story.character.referenceImage = { kind: "local", path: "missing-image.png" };
  const original = JSON.stringify(story);
  await mkdir(join(folder, "story"));
  await writeFile(output, original);

  const generated = await createStoryStills(folder);
  assert.equal(generated.output, join(folder, "story", "stills"));
  assert.deepEqual(generated.story, story);
  const expectedFiles = ["character.svg", "intro-1.svg", "intro-2.svg", "outro-1.svg", "scene-index.json"];
  const assets = async () => {
    assert.deepEqual((await readdir(generated.output)).sort(), expectedFiles);
    return Promise.all(expectedFiles.map((file) => readFile(join(generated.output, file), "utf8")));
  };
  const [reference, first, second, outro, index] = await assets();
  assert.deepEqual(JSON.parse(index), {
    storyboardVersion: 1, recordingId: story.recordingId, renderer: "local", characterReference: "character.svg",
    scenes: [
      { phase: "intro", sceneId: "../../outside", file: "intro-1.svg" },
      { phase: "intro", sceneId: "follow-up", file: "intro-2.svg" },
      { phase: "outro", sceneId: "outro-1", file: "outro-1.svg" },
    ],
  });
  for (const still of [first, second, outro]) {
    assert.match(still, /width="1280" height="720"/);
    const embedded = still.match(/data:image\/svg\+xml;base64,([^"]+)"/)?.[1];
    assert.ok(embedded);
    assert.equal(Buffer.from(embedded, "base64").toString("utf8"), reference);
    assert.doesNotMatch(still, /<text|<script|separately editable caption|missing-image\.png/);
  }
  assert.notEqual(first, second);
  assert.notEqual(first, outro);
  assert.equal(await readFile(output, "utf8"), original);
  assert.deepEqual((await readdir(join(folder, "story"))).sort(), ["stills", "story.json"]);
  await assert.rejects(createStoryStills(folder), /Story stills already exist/);
  assert.deepEqual(await assets(), [reference, first, second, outro, index]);
  await rm(generated.output, { recursive: true });
  await createStoryStills(folder);
  assert.deepEqual(await assets(), [reference, first, second, outro, index]);
});

test("does not write stills through a symlinked storyboard directory", async (t) => {
  const { folder, root, story, outputDir } = await fixture(t);
  const other = join(root, "elsewhere");
  await mkdir(other);
  await writeFile(join(other, "story.json"), JSON.stringify(story));
  await symlink(other, outputDir);
  await assert.rejects(createStoryStills(folder), /must be a directory, not a symlink/);
  assert.deepEqual(await readdir(other), ["story.json"]);
});

test("uses Firefly only when requested, keeps its downloaded images private from auth headers, and verifies their hashes", async (t) => {
  const { folder, story, output, outputDir } = await fixture(t);
  await mkdir(outputDir);
  await writeFile(output, JSON.stringify(story));
  const imageBytes = execFileSync("magick", ["-size", "128x72", "xc:white", "jpeg:-"]);
  const calls: { url: string; init?: RequestInit }[] = [];
  const generationBodies: Record<string, unknown>[] = [];
  const request = t.mock.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === "https://firefly-api.adobe.io/v2/storage/image") {
      assert.equal(init?.method, "POST");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer example-token");
      assert.equal(new Headers(init?.headers).get("x-api-key"), "example-client");
      assert.equal(new Headers(init?.headers).get("content-type"), "image/jpeg");
      assert.deepEqual(Buffer.from(init?.body as Uint8Array), imageBytes);
      return Response.json({ images: [{ id: "intro-upload-id" }] });
    }
    if (url === "https://firefly-api.adobe.io/v3/images/generate") {
      assert.equal(init?.method, "POST");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer example-token");
      assert.equal(new Headers(init?.headers).get("x-api-key"), "example-client");
      const body = JSON.parse(String(init?.body));
      generationBodies.push(body);
      assert.equal(body.numVariations, 1);
      assert.deepEqual(body.size, { width: 1344, height: 756 });
      assert.equal(body.contentClass, "art");
      assert.match(body.prompt, /Flat 2D cartoon illustration/);
      assert.match(body.prompt, /Alex/);
      assert.match(body.prompt, /Green shirt, silver laptop/);
      assert.ok(body.prompt.length <= 1024);
      assert.doesNotMatch(body.prompt, /recording describes opening Reports/);
      return Response.json({ outputs: [{ image: { url: "https://images.adobe.test/scene.jpg" } }] });
    }
    assert.equal(url, "https://images.adobe.test/scene.jpg");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    assert.equal(new Headers(init?.headers).has("x-api-key"), false);
    return new Response(imageBytes, { headers: { "content-type": "image/jpeg" } });
  });

  const generated = await createStoryStills(folder, {
    renderer: "firefly", clientId: "example-client", bearerToken: "Bearer example-token", request,
  });
  assert.equal(generated.renderer, "firefly");
  assert.equal(generated.characterReference, null);
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), [
    "/v3/images/generate", "/scene.jpg", "/v2/storage/image", "/v3/images/generate", "/scene.jpg",
  ]);
  assert.equal(generationBodies[0].style, undefined);
  const reference = { imageReference: { source: { uploadId: "intro-upload-id" } } };
  assert.deepEqual(generationBodies[1].style, { ...reference, strength: 60 });
  assert.equal(generationBodies[1].structure, undefined);
  assert.match(String(generationBodies[1].prompt), /not its pose, mood or background/);
  assert.deepEqual((await readdir(generated.output)).sort(), ["intro-1.jpg", "outro-1.jpg", "scene-index.json"]);

  // An approved intro can be kept while only the outro is regenerated from it.
  const previous = join(outputDir, "stills-previous");
  await rename(generated.output, previous);
  calls.length = 0;
  generationBodies.length = 0;
  const regenerated = await createStoryStills(folder, {
    renderer: "firefly", clientId: "example-client", bearerToken: "example-token", request, keepIntroFrom: previous,
  });
  assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), [
    "/v2/storage/image", "/v3/images/generate", "/scene.jpg",
  ]);
  assert.equal(generationBodies.length, 1);
  assert.deepEqual(await readFile(join(regenerated.output, "intro-1.jpg")), await readFile(join(previous, "intro-1.jpg")));
  await rm(previous, { recursive: true });
  const loaded = await readStoryStills(outputDir, story);
  assert.deepEqual(loaded.entries.map(({ file, still }) => [file, still]), [
    ["intro-1.jpg", imageBytes], ["outro-1.jpg", imageBytes],
  ]);
  const indexPath = join(generated.output, "scene-index.json");
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  assert.equal(index.scenes[0].sha256, createHash("sha256").update(imageBytes).digest("hex"));
  const speech = execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=24000:duration=0.35",
    "-ac", "2", "-c:a", "vorbis", "-strict", "-2", "-f", "ogg", "pipe:1",
  ]);
  await createStoryClips(folder, async () => speech);
  await createStorySceneManifest(folder);
  const manifest = await verifyStorySceneManifest(folder);
  assert.equal(manifest.manifest.renderer, "firefly");
  assert.equal(manifest.manifest.characterReference, null);
  assert.deepEqual(manifest.manifest.scenes.map(({ still }) => still), [
    "stills/intro-1.jpg", "stills/outro-1.jpg",
  ]);
  await writeFile(join(generated.output, "intro-1.jpg"), Buffer.from("tampered"));
  await assert.rejects(readStoryStills(outputDir, story), /does not match its saved hash/);
});

test("requires Firefly credentials and cleans partial files after provider errors without local fallback", async (t) => {
  const { folder, story, output, outputDir } = await fixture(t);
  await mkdir(outputDir);
  await writeFile(output, JSON.stringify(story));
  await assert.rejects(createStoryStills(folder, { renderer: "firefly" }), /FIREFLY_CLIENT_ID and BEARER_TOKEN/);
  assert.deepEqual(await readdir(outputDir), ["story.json"]);

  let generationCount = 0;
  const imageBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const request = t.mock.fn<typeof fetch>(async (input) => {
    if (String(input) === "https://firefly-api.adobe.io/v2/storage/image") {
      return Response.json({ images: [{ id: "intro-upload-id" }] });
    }
    if (String(input) !== "https://firefly-api.adobe.io/v3/images/generate") {
      return new Response(imageBytes, { headers: { "content-type": "image/jpeg" } });
    }
    generationCount++;
    if (generationCount === 1) {
      return Response.json({ outputs: [{ image: { url: "https://images.adobe.test/scene.jpg" } }] });
    }
    return new Response("denied", { status: 403 });
  });
  await assert.rejects(createStoryStills(folder, {
    renderer: "firefly", clientId: "example-client", bearerToken: "example-token", request,
  }), /Firefly image generation failed \(403\)/);
  assert.equal(generationCount, 2);
  assert.deepEqual(await readdir(outputDir), ["story.json"]);
});

test("the stills CLI rejects an invalid storyboard before producing assets", async (t) => {
  const { folder, root, output } = await fixture(t);
  await mkdir(join(folder, "story"));
  await writeFile(output, "{}");
  const entry = fileURLToPath(new URL("./create-stills.ts", import.meta.url));
  assert.throws(() => execFileSync(process.execPath, [entry, "recording"], {
    encoding: "utf8", env: { INIT_CWD: root }, stdio: "pipe",
  }), (error: unknown) => {
    assert.ok(error instanceof Error && "stderr" in error && "status" in error);
    assert.equal(error.status, 1);
    assert.match(String(error.stderr), /Story still generation failed: Cannot use saved story/);
    return true;
  });
  assert.deepEqual(await readdir(join(folder, "story")), ["story.json"]);
});

test("packages the full offline story assets flow with real motion, audio and editable overlays", async (t) => {
  const recordingName = "review [copy] %d";
  const { folder, root, story, output, outputDir } = await fixture(t, recordingName);
  const intro = story.scenes.intro[0];
  intro.id = "../opaque-intro-id";
  intro.narration.push({ kind: "fictional", text: "Then Alex takes a breath." });
  const originalText = intro.narration[0].text;
  await createStory(folder, "offline-test-key", {}, async () => completion(story));
  const stills = await createStoryStills(folder);

  // Editing an overlay does not require regenerating its still and must not affect speech.
  intro.overlayText.push({ kind: "fictional", text: "Editable caption, not narration." });
  const reviewed = JSON.stringify(story);
  await writeFile(output, reviewed);
  const sampleClips = [0.737, 1.173].map((duration) => execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=24000:duration=${duration}`,
    "-ac", "2", "-c:a", "vorbis", "-strict", "-2", "-f", "ogg", "pipe:1",
  ]));
  // Vorbis encoding can round the source duration. The video must cover the decoded samples.
  const sampleCounts = sampleClips.map((input) => execFileSync("ffmpeg", [
    "-v", "error", "-f", "ogg", "-i", "pipe:0", "-ar", "24000", "-ac", "1", "-f", "s16le", "pipe:1",
  ], { input }).length / 2);
  const durations = sampleCounts.map((samples) => samples / 24_000);
  const frames = durations.map((seconds) => Math.ceil(seconds * 30));
  const spoken: string[] = [];
  const result = await createStoryClips(folder, async (text) => {
    const audio = sampleClips[spoken.length];
    spoken.push(text);
    return audio;
  });
  assert.deepEqual(spoken, [
    "Alex pauses at the laptop, unsure of the next step. Then Alex takes a breath.",
    "The recording describes opening Reports.",
  ]);
  assert.deepEqual(result.scenes, [
    { phase: "intro", sceneId: "../opaque-intro-id", audio: "intro-1.wav", video: "intro-1.mp4", durationMs: sampleCounts[0] / 24 },
    { phase: "outro", sceneId: "outro-1", audio: "outro-1.wav", video: "outro-1.mp4", durationMs: sampleCounts[1] / 24 },
  ]);
  assert.deepEqual(result.unresolvedContext, story.unresolvedContext);
  assert.equal(await readFile(output, "utf8"), reviewed);
  assert.deepEqual((await readdir(result.output)).sort(), [
    "clip-index.json", "intro-1.mp4", "intro-1.wav", "outro-1.mp4", "outro-1.wav",
  ]);
  const probe = (file: string) => JSON.parse(execFileSync("ffprobe", [
    "-v", "error", "-show_entries", "stream=codec_name,width,height,nb_frames,duration", "-of", "json", file,
  ], { encoding: "utf8" })).streams;
  for (const [index, clip] of result.scenes.entries()) {
    const [audio] = probe(join(result.output, clip.audio));
    const path = join(result.output, clip.video);
    const [video, muxedAudio] = probe(path);
    assert.equal(audio.codec_name, "pcm_s16le");
    assert.equal(Math.round(Number(audio.duration) * 24_000), sampleCounts[index]);
    assert.equal(muxedAudio.codec_name, "aac");
    assert.equal(Math.round(Number(muxedAudio.duration) * 24_000), sampleCounts[index]);
    assert.equal(video.codec_name, "h264");
    assert.deepEqual([video.width, video.height], [1280, 720]);
    assert.equal(Number(video.nb_frames), frames[index]);
    const frameHashes = execFileSync("ffmpeg", ["-v", "error", "-i", path,
      "-map", "0:v:0", "-f", "framemd5", "pipe:1"], { encoding: "utf8" }).trim().split("\n")
      .filter((line) => !line.startsWith("#")).map((line) => line.split(",").at(-1));
    assert.notEqual(frameHashes[0], frameHashes.at(-1));
  }
  assert.deepEqual(JSON.parse(await readFile(join(stills.output, "scene-index.json"), "utf8")).scenes, stills.scenes);
  await assert.rejects(createStoryClips(folder, async () => {
    assert.fail("Existing clips should prevent synthesis");
  }), /Story clips already exist/);

  const manifestPath = join(outputDir, "scene-manifest.json");
  const clipIndex = join(result.output, "clip-index.json");
  const savedIndex = await readFile(clipIndex);
  await rm(clipIndex);
  await assert.rejects(createStorySceneManifest(folder), /Missing or invalid clip index/);
  await writeFile(clipIndex, savedIndex);

  const outroPath = join(result.output, "outro-1.mp4");
  const outro = await readFile(outroPath);
  await rm(outroPath);
  await assert.rejects(createStorySceneManifest(folder), /outro-1\.mp4/);
  await writeFile(outroPath, await readFile(join(result.output, "intro-1.mp4")));
  await assert.rejects(createStorySceneManifest(folder), /Clip streams or duration do not match.*outro-1\.mp4/);
  await writeFile(outroPath, outro);

  // A different but duration-compatible WAV must not be accepted as the original narration.
  const introPath = join(result.output, "intro-1.wav");
  const originalAudio = await readFile(introPath);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i",
    "sine=frequency=880:sample_rate=24000", "-af", `atrim=end_sample=${sampleCounts[0]}`, "-c:a", "pcm_s16le", introPath]);
  await assert.rejects(createStorySceneManifest(folder), /Story clips do not match/);
  await writeFile(introPath, originalAudio);

  intro.narration[0].text = "Alex says something different.";
  await writeFile(output, JSON.stringify(story));
  await assert.rejects(createStorySceneManifest(folder), /Story clips do not match/);
  intro.narration[0].text = originalText;
  await writeFile(output, reviewed);
  assert.deepEqual((await readdir(outputDir)).sort(), ["clips", "stills", "story.json"]);

  const entry = fileURLToPath(new URL("./create-manifest.ts", import.meta.url));
  const cli = execFileSync(process.execPath, [entry, recordingName], {
    encoding: "utf8", env: { ...process.env, INIT_CWD: root }, stdio: ["ignore", "pipe", "pipe"],
  });
  assert.match(cli, /2 verified scene clips/);
  const persisted = await readFile(manifestPath, "utf8");
  const verified = await verifyStorySceneManifest(folder);
  assert.deepEqual(JSON.parse(persisted), verified.manifest);
  const { scenes, ...header } = verified.manifest;
  assert.deepEqual(header, {
    version: 1, recordingId: story.recordingId, storyboard: "story.json",
    renderer: "local", characterReference: "stills/character.svg",
  });
  for (const { sha256 } of scenes) {
    assert.deepEqual(Object.keys(sha256), ["narrationText", "still", "narration", "clip"]);
    for (const digest of Object.values(sha256)) assert.match(digest, /^[a-f0-9]{64}$/u);
  }
  assert.deepEqual(scenes.map(({ sha256, ...scene }) => scene), [
    {
      phase: "intro", sceneId: "../opaque-intro-id", still: "stills/intro-1.svg",
      narration: "clips/intro-1.wav", clip: "clips/intro-1.mp4",
      narrationDurationMs: sampleCounts[0] / 24, clipDurationMs: frames[0] * 1_000 / 30,
    },
    {
      phase: "outro", sceneId: "outro-1", still: "stills/outro-1.svg",
      narration: "clips/outro-1.wav", clip: "clips/outro-1.mp4",
      narrationDurationMs: sampleCounts[1] / 24, clipDurationMs: frames[1] * 1_000 / 30,
    },
  ]);
  await assert.rejects(createStorySceneManifest(folder), /manifest already exists/);
  intro.overlayText.push({ kind: "fictional", text: "Edited after packaging." });
  await writeFile(output, JSON.stringify(story));
  const overlayOnly = await verifyStorySceneManifest(folder);
  assert.deepEqual(overlayOnly.story.scenes.intro[0].overlayText, intro.overlayText);
  assert.deepEqual(overlayOnly.manifest, verified.manifest);
  const timeline = await loadStoryTimelineInput(folder);
  assert.equal(timeline.manifestPath, manifestPath);
  assert.deepEqual(timeline.scenes.map(({ phase, sceneId, clip, clipDurationMs }) =>
    ({ phase, sceneId, clip, clipDurationMs })), [
    {     phase: "intro", sceneId: intro.id, clip: join(result.output, "intro-1.mp4"), clipDurationMs: frames[0] * 1_000 / 30 },
    { phase: "outro", sceneId: "outro-1", clip: join(result.output, "outro-1.mp4"), clipDurationMs: 1200 },
  ]);
  assert.deepEqual(timeline.scenes[0].storyboardScene.overlayText, intro.overlayText);
  assert.deepEqual(timeline.story.unresolvedContext, story.unresolvedContext);

  const editorEntry = fileURLToPath(new URL("../step-5-prepare-editor/prepare-editor.ts", import.meta.url));
  const preflight = () => execFileSync(process.execPath, [editorEntry, recordingName, "--verify-story"], {
    encoding: "utf8", env: { PATH: process.env.PATH, INIT_CWD: root }, stdio: ["ignore", "pipe", "pipe"],
  });
  const beforePreflight = (await readdir(folder)).sort();
  assert.match(preflight(), /Verified 2 story scenes.*No editor project was created/);

  intro.narration[0].text = "Changed after packaging.";
  await writeFile(output, JSON.stringify(story));
  await assert.rejects(verifyStorySceneManifest(folder), /Story clips do not match/);
  assert.throws(preflight, /Editor preparation failed: Story clips do not match/);
  assert.deepEqual((await readdir(folder)).sort(), beforePreflight);
  intro.narration[0].text = originalText;
  await writeFile(output, reviewed);
  const replacement = Buffer.from(originalAudio);
  replacement[replacement.length - 1] ^= 1;
  await writeFile(introPath, replacement);
  await assert.rejects(verifyStorySceneManifest(folder), /Story clips do not match/);
  await writeFile(introPath, originalAudio);

  const tampered = {
    ...verified.manifest, scenes: scenes.map((scene) => ({ ...scene, narration: "../../elsewhere.wav" })),
  };
  await writeFile(manifestPath, JSON.stringify(tampered));
  await assert.rejects(verifyStorySceneManifest(folder), /manifest is stale or invalid/);
  assert.deepEqual(JSON.parse(await readFile(manifestPath, "utf8")), tampered);
  await writeFile(manifestPath, persisted);
  const verification = execFileSync(process.execPath, [entry, recordingName, "--verify"], {
    encoding: "utf8", env: { PATH: process.env.PATH, INIT_CWD: root }, stdio: ["ignore", "pipe", "pipe"],
  });
  assert.match(verification, /^Verified .*2 verified scene clips/m);
  assert.equal(await readFile(manifestPath, "utf8"), persisted);
  assert.equal(await readFile(output, "utf8"), reviewed);
  assert.deepEqual(await readFile(introPath), originalAudio);
  assert.deepEqual(await readFile(outroPath), outro);
});

test("assembles multiple story scenes around the demo without changing its corrected internal timing", async (t) => {
  const { folder, story, output, outputDir } = await fixture(t);
  const intro = story.scenes.intro[0];
  intro.overlayText.push({ kind: "fictional", text: "Keep <this> editable." });
  story.scenes.intro.push({ ...intro, id: "../second-intro", overlayText: [] });
  await mkdir(outputDir);
  await writeFile(output, JSON.stringify(story));
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-nostdin", ...args]);
  const wav = (duration: number, path: string) => ffmpeg("-f", "lavfi", "-i",
    `sine=frequency=440:sample_rate=24000:duration=${duration}`, "-c:a", "pcm_s16le", "-f", "wav", path);
  await createStoryStills(folder);
  const clips = await createStoryClips(folder, async () => execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=24000:duration=0.42",
    "-ac", "2", "-c:a", "vorbis", "-strict", "-2", "-f", "ogg", "pipe:1",
  ]));
  await createStorySceneManifest(folder);
  await mkdir(join(folder, "step-2-classify-zoom"));
  const voiceover = join(folder, "step-4-generate-voiceover");
  await mkdir(voiceover);
  wav(1.4, join(voiceover, "voiceover.wav"));
  ffmpeg("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2",
    "-c:v", "libvpx-vp9", join(folder, "recording.webm"));
  await writeFile(join(folder, "step-2-classify-zoom", "zoom-points.json"), JSON.stringify({
    version: 1, timeUnit: "ms", timeOrigin: "recording",
    zooms: [{ id: 1, startMs: 200, endMs: 1000, actionMs: 600, scale: 2, focus: [{ t: 600, x: 0.5, y: 0.5 }] }],
  }));
  await writeFile(join(folder, "pointer-events.json"), JSON.stringify({
    version: 1, timeUnit: "ms", events: [
      { type: "viewport", t: 0, width: 320, height: 180 },
      { type: "pointermove", t: 300, x: 160, y: 90 },
    ],
  }));
  await writeFile(join(voiceover, "voiceover.srt"), "1\n00:00:00,250 --> 00:00:01,100\nDemo caption.\n");

  const { output: demoOutput, project: demo } = await prepareEditor(folder, { audioOffsetMs: -120 });
  assert.equal(demo.storyTimeline, undefined);
  const manifestPath = join(outputDir, "scene-manifest.json");
  const manifest = await readFile(manifestPath);
  intro.narration[0].text = "Changed after packaging.";
  await writeFile(output, JSON.stringify(story));
  await assert.rejects(prepareEditor(folder, { withStory: true }), /Story clips do not match/);
  assert.ok(!(await readdir(folder)).some((name) => name === "step-5-story-editor" || name.startsWith(".editor-")));
  intro.narration[0].text = "Alex pauses at the laptop, unsure of the next step.";
  await writeFile(output, JSON.stringify(story));
  const combined = await prepareEditor(folder, { withStory: true, audioOffsetMs: -120 });
  assert.notEqual(combined.output, demoOutput);
  const { project } = combined;
  assert.ok(project.storyTimeline);
  const { scenes, demoStartMs, demoDurationMs } = project.storyTimeline;
  assert.deepEqual(scenes.map(({ phase, sceneId, startMs }) => ({ phase, sceneId, startMs })), [
    { phase: "intro", sceneId: intro.id, startMs: 0 },
    { phase: "intro", sceneId: "../second-intro", startMs: scenes[0].durationMs },
    { phase: "outro", sceneId: "outro-1", startMs: demoStartMs + demo.durationMs },
  ]);
  assert.equal(demoStartMs, 2 * Math.ceil(13_000 / 30));
  assert.equal(demoDurationMs, demo.durationMs);
  assert.equal(project.durationMs, scenes[2].startMs + scenes[2].durationMs);
  assert.equal(project.audioStartMs, demoStartMs);
  assert.equal(project.audioTrimMs, 120);
  assert.equal(project.audioDurationMs, demo.audioDurationMs);
  assert.equal(project.captions[0].startMs, demoStartMs + 130);
  assert.equal(project.captions[0].endMs, demoStartMs + 980);
  assert.equal(project.zooms[0].startMs, demoStartMs + 200);
  assert.equal(project.zooms[0].actionMs, demoStartMs + 600);
  assert.equal(project.zooms[0].endMs, demoStartMs + 1000);
  assert.equal(project.zooms[0].focus[0].t, demoStartMs + 600);
  assert.deepEqual(project.cursor.slice(0, -1), demo.cursor.map((sample) => ({ ...sample, t: sample.t + demoStartMs })));
  assert.equal(project.cursor.at(-1)?.t, scenes[2].startMs);
  assert.equal(project.cursor.at(-1)?.visible, false);
  assert.deepEqual(scenes[0].overlayText, intro.overlayText);
  for (const [index, scene] of scenes.entries()) {
    const { audio, video } = clips.scenes[index];
    assert.deepEqual(await readFile(join(combined.output, scene.video)), await readFile(join(clips.output, video)));
    assert.deepEqual(await readFile(join(combined.output, scene.audio)), await readFile(join(clips.output, audio)));
  }
  const html = await readFile(join(combined.output, "index.html"), "utf8");
  assert.ok(html.includes(`src="assets/screen.mp4" data-start="${demoStartMs / 1000}" data-duration="${demoDurationMs / 1000}"`));
  assert.ok(html.includes(`src="assets/voiceover.wav" data-start="${demoStartMs / 1000}"\n    data-media-start="0.12"`));
  assert.ok(html.includes(`src="assets/story-3.mp4"\n    data-start="${scenes[2].startMs / 1000}"`));
  assert.match(html, /<span>Keep &lt;this&gt; editable\.<\/span>/u);
  const editor = await startEditorServer(combined.output);
  try {
    const origin = new URL(editor.url).origin;
    for (const [asset, type] of [["story-1.mp4", "video/mp4"], ["story-3.wav", "audio/wav"]]) {
      const media = await fetch(`${origin}/project/assets/${asset}`, { headers: { range: "bytes=0-9" } });
      assert.equal(media.status, 206);
      assert.equal(media.headers.get("content-type"), type);
      assert.equal((await media.arrayBuffer()).byteLength, 10);
    }
    assert.equal((await fetch(`${origin}/project/assets/story-4.mp4`, { method: "HEAD" })).status, 404);
    const apply = (captions: typeof project.captions) => fetch(`${origin}/api/apply`, {
      method: "PUT", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ revision: 0, captions, zooms: project.zooms, values: { storyOverlay1_1: "<edited>" } }),
    });
    const outsideDemo = await apply([{ ...project.captions[0], startMs: 0 }]);
    assert.equal(outsideDemo.status, 400);
    const applied = await apply(project.captions);
    const state = await applied.json();
    assert.equal(applied.status, 200, JSON.stringify(state));
    assert.equal(state.values.storyOverlay1_1, "<edited>");
    assert.equal(state.voiceDirty, false);
    assert.deepEqual(state.project.storyTimeline, project.storyTimeline);
    const persisted = JSON.parse(await readFile(join(combined.output, "project.json"), "utf8"));
    assert.equal(persisted.settings.storyOverlay1_1, "<edited>");
  } finally { await editor.close(); }
  assert.deepEqual(await readFile(manifestPath), manifest);
  assert.deepEqual(JSON.parse(await readFile(join(demoOutput, "project.json"), "utf8")), demo);
  await assert.rejects(prepareEditor(folder, { withStory: true }), /already exists/);
});

test("rejects stale or tampered stills before synthesis and publishes nothing on bad speech", async (t) => {
  const { folder, story, output, outputDir } = await fixture(t);
  await mkdir(outputDir);
  await writeFile(output, JSON.stringify(story));
  const stills = await createStoryStills(folder);
  const neverSynthesize = async () => assert.fail("Invalid stills must prevent synthesis");
  const indexPath = join(stills.output, "scene-index.json");
  const savedIndex = await readFile(indexPath, "utf8");
  const index = JSON.parse(savedIndex);
  index.scenes[0].file = "../../elsewhere.svg";
  await writeFile(indexPath, JSON.stringify(index));
  await assert.rejects(createStoryClips(folder, neverSynthesize), /index does not match/);
  await writeFile(indexPath, savedIndex);

  const stillPath = join(stills.output, "outro-1.svg");
  const savedStill = await readFile(stillPath, "utf8");
  await writeFile(stillPath, "<svg/>");
  await assert.rejects(createStoryClips(folder, neverSynthesize), /still does not match.*outro-1/);
  await writeFile(stillPath, savedStill);
  await assert.rejects(createStoryClips(folder, async () => Buffer.alloc(0)),
    /Cannot generate clip intro-1: Synthesizer returned empty audio/);
  assert.deepEqual((await readdir(outputDir)).sort(), ["stills", "story.json"]);
});

test("resolves recording and briefing from the npm caller directory and prints warnings once without credentials", async (t) => {
  const { root, story, output } = await fixture(t);
  const briefing = { product: "Offline example", userGoal: "Review reports." };
  await writeFile(join(root, "briefing.json"), JSON.stringify(briefing));
  const log = t.mock.method(console, "log", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const request = t.mock.fn<typeof fetch>(async (_url, init) => {
    assert.equal(typeof init?.body, "string");
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(JSON.parse(body.messages[1].content).briefing, briefing);
    return completion(story);
  });
  await runStoryCommand(["recording", "--briefing", "briefing.json"], {
    cwd: root, apiKey: "offline-test-key", request,
  });
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [[`Wrote ${output}`]]);
  const warnings = warn.mock.calls.map(({ arguments: args }) => args.join(" "));
  assert.equal(warnings.length, 3);
  assert.equal(new Set(warnings).size, warnings.length);
  assert.equal(warnings.filter((warning) => warning.includes("Recording identity")).length, 1);
  assert.ok(!JSON.stringify([...log.mock.calls, ...warn.mock.calls]).includes("offline-test-key"));
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), story);
});

test("help and argument/key errors never request generation", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const request = t.mock.fn<typeof fetch>(async () => { throw new Error("Must not request"); });
  const options = { cwd: tmpdir(), request };
  await runStoryCommand(["--help"], options);
  assert.match(String(log.mock.calls[0].arguments[0]), /Usage:.*generate-story.*--briefing/);
  for (const args of [[], ["one", "two"], [" "], ["recording", "--briefing", " "]]) {
    await assert.rejects(runStoryCommand(args, options), /Usage:/);
  }
  await assert.rejects(runStoryCommand(["recording", "--unknown"], options), /Unknown option/);
  await assert.rejects(runStoryCommand(["recording", "--briefing"], options), {
    code: "ERR_PARSE_ARGS_INVALID_OPTION_VALUE",
  });
  await assert.rejects(runStoryCommand(["recording"], options), /Set OPENAI_API_KEY/);
  assert.equal(request.mock.callCount(), 0);
});

test("the actual CLI supports help and reports missing credentials without loading an env file", () => {
  const entry = fileURLToPath(new URL("./create-story.ts", import.meta.url));
  const options = { encoding: "utf8" as const, env: {} };
  assert.match(execFileSync(process.execPath, [entry, "--help"], options), /Usage:.*generate-story/);
  assert.throws(() => execFileSync(process.execPath, [entry, "missing-recording"], {
    ...options, stdio: "pipe",
  }), (error: unknown) => {
    assert.ok(error instanceof Error && "stderr" in error && "status" in error);
    assert.equal(error.status, 1);
    assert.match(String(error.stderr), /Story generation failed: Set OPENAI_API_KEY/);
    return true;
  });
});

test("refuses existing files, directories and dangling symlinks before any provider request", async (t) => {
  const { folder, story, outputDir, output } = await fixture(t);
  await mkdir(outputDir);
  const request = t.mock.fn<typeof fetch>(async () => completion(story));
  await writeFile(output, "manually reviewed story\n");
  await assert.rejects(createStory(folder, "offline-test-key", {}, request), /Story already exists.*Refusing to overwrite/);
  assert.equal(await readFile(output, "utf8"), "manually reviewed story\n");
  await rm(output);
  await mkdir(output);
  await assert.rejects(createStory(folder, "offline-test-key", {}, request), /Story already exists/);
  await rm(output, { recursive: true });
  await symlink(join(outputDir, "missing-target.json"), output);
  await assert.rejects(createStory(folder, "offline-test-key", {}, request), /Story already exists/);
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(await readdir(outputDir), ["story.json"]);
});

test("input, provider and output-validation failures never publish a story and remove temporary files", async (t) => {
  const { folder, transcriptPath, story, outputDir } = await fixture(t);
  const neverRequest = t.mock.fn<typeof fetch>(async () => completion(story));
  const original = await readFile(transcriptPath, "utf8");
  await writeFile(transcriptPath, "{");
  await assert.rejects(createStory(folder, "offline-test-key", {}, neverRequest), /Invalid JSON in Step 1/);
  await rm(transcriptPath);
  await assert.rejects(createStory(folder, "offline-test-key", {}, neverRequest), /Missing Step 1/);
  await writeFile(transcriptPath, original);
  await assert.rejects(createStory(folder, "offline-test-key", {
    briefingPath: join(folder, "missing-briefing.json"),
  }, neverRequest), /Missing story briefing/);
  assert.equal(neverRequest.mock.callCount(), 0);
  for (const [request, expected] of [
    [async () => new Response("provider details", { status: 503 }), /HTTP 503/],
    [async () => completion(null), /Invalid story root/],
    [async () => completion({ ...story, recordingId: "wrong-recording" }), /recordingId/],
    [async () => new Response("{"), /invalid response JSON/],
    [async () => { throw new Error("Offline transport failure"); }, /Offline transport failure/],
  ] as const) {
    await assert.rejects(createStory(folder, "offline-test-key", {}, request), expected);
    assert.deepEqual(await readdir(outputDir), []);
  }
});

test("an output created during generation is never replaced and scratch files are removed", async (t) => {
  const { folder, story, outputDir, output } = await fixture(t);
  await assert.rejects(createStory(folder, "offline-test-key", {}, async () => {
    await writeFile(output, "reviewed while generation was pending\n", { flag: "wx" });
    return completion(story);
  }), /Story already exists.*Refusing to overwrite/);
  assert.equal(await readFile(output, "utf8"), "reviewed while generation was pending\n");
  assert.deepEqual(await readdir(outputDir), ["story.json"]);
});

test("two concurrent runs can publish only one complete story without overwriting", { timeout: 5_000 }, async (t) => {
  const { folder, story, outputDir, output } = await fixture(t);
  let arrivals = 0;
  let release: () => void = () => { throw new Error("Barrier not initialized"); };
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const request: typeof fetch = async () => {
    const number = ++arrivals;
    if (arrivals === 2) release();
    await ready;
    return completion({
      ...story, character: { ...story.character, name: { kind: "fictional", text: `Draft ${number}` } },
    });
  };
  const results = await Promise.allSettled([
    createStory(folder, "offline-test-key", {}, request),
    createStory(folder, "offline-test-key", {}, request),
  ]);
  assert.equal(arrivals, 2);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.ok(rejected?.status === "rejected");
  assert.match(String(rejected.reason), /Story already exists.*Refusing to overwrite/);
  const saved = JSON.parse(await readFile(output, "utf8"));
  assert.ok(saved.character.name.text === "Draft 1" || saved.character.name.text === "Draft 2");
  assert.deepEqual(await readdir(outputDir), ["story.json"]);
});
