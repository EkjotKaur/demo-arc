import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { narrationSignature, type EditorProject } from "./project.ts";
import { regenerateWithSpeech } from "./voiceover.ts";

const project: EditorProject = {
  width: 640, height: 360, durationMs: 3_000,
  audioStartMs: 700, audioTrimMs: 300, audioDurationMs: 2_000, audioFile: "original.wav",
  captions: [{ startMs: 500, endMs: 900, text: "First", originalText: "Earlier" },
    { startMs: 2_000, endMs: 2_700, text: "Second" }],
  zooms: [], cursor: [], warnings: ["Keep this"], revision: 3,
};
const pcm = (durationMs: number) => {
  const audio = Buffer.alloc(durationMs * 24 * 2);
  for (let offset = 0; offset < audio.length; offset += 2) {
    audio.writeInt16LE(Math.round(5_000 * Math.sin(offset / 2 * Math.PI * 2 * 220 / 24_000)), offset);
  }
  return audio;
};
let ffmpegAvailable = false;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
  ffmpegAvailable = true;
} catch {}
const integration = { skip: !ffmpegAvailable && "ffmpeg is not installed" };
const log = () => {};

async function fixture(run: (directory: string, output: string) => Promise<void>) {
  const directory = await mkdtemp(join(process.cwd(), ".voiceover-test-"));
  try {
    await run(directory, join(directory, "draft.wav"));
    assert.deepEqual((await readdir(directory)).filter((name) => name.startsWith(".voiceover-")), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function wavPcm(wav: Buffer) {
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  for (let offset = 12; offset + 8 <= wav.length;) {
    const size = wav.readUInt32LE(offset + 4);
    if (wav.toString("ascii", offset, offset + 4) === "fmt ") {
      assert.equal(wav.readUInt16LE(offset + 8), 1);
      assert.equal(wav.readUInt16LE(offset + 10), 1);
      assert.equal(wav.readUInt32LE(offset + 12), 24_000);
      assert.equal(wav.readUInt16LE(offset + 22), 16);
    }
    if (wav.toString("ascii", offset, offset + 4) === "data") return wav.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + size % 2;
  }
  throw new Error("Missing WAV data");
}

test("uses following gaps before speeding up, rebuilding shifted/trimmed audio on the video axis", integration, async () => {
  await fixture(async (_directory, output) => {
    const before = structuredClone(project);
    const spoken = [pcm(1_200), pcm(200)];
    const calls: string[] = [];
    const next = await regenerateWithSpeech(project, output, log, new AbortController().signal, async (text) => {
      calls.push(text);
      return spoken[calls.length - 1];
    });
    assert.deepEqual(calls, ["First", "Second"]);
    assert.deepEqual(project, before);
    assert.deepEqual(next.captions, [{ ...project.captions[0], endMs: 1_700 }, project.captions[1]]);
    assert.equal(next.audioStartMs, 0);
    assert.equal(next.audioTrimMs, 0);
    assert.equal(next.audioDurationMs, 3_000);
    assert.equal(next.voiceSignature, narrationSignature(next));
    assert.equal(next.audioFile, project.audioFile);
    assert.deepEqual(next.warnings, project.warnings);
    const audio = wavPcm(await readFile(output));
    assert.equal(audio.length, 3_000 * 48);
    assert.deepEqual(audio.subarray(0, 500 * 48), Buffer.alloc(500 * 48));
    assert.deepEqual(audio.subarray(500 * 48, 1_700 * 48), spoken[0]);
    assert.deepEqual(audio.subarray(1_700 * 48, 2_000 * 48), Buffer.alloc(300 * 48));
    assert.deepEqual(audio.subarray(2_000 * 48, 2_200 * 48), spoken[1]);
    assert.deepEqual(audio.subarray(2_200 * 48), Buffer.alloc(800 * 48));
  });
});

test("regenerates only edited captions and keeps the existing narration for the rest", integration, async () => {
  await fixture(async (directory, output) => {
    const original = pcm(3_000);
    await writeFile(join(directory, "original.pcm"), original);
    execFileSync("ffmpeg", ["-v", "error", "-f", "s16le", "-ar", "24000", "-ac", "1",
      "-i", join(directory, "original.pcm"), "-c:a", "pcm_s16le", join(directory, "original.wav")]);
    await rm(join(directory, "original.pcm"));
    const saved = { ...project, audioStartMs: 0, audioTrimMs: 0, audioDurationMs: 3_000,
      captions: [{ startMs: 500, endMs: 900, text: "First" }, { startMs: 2_000, endMs: 2_700, text: "Second" }] };
    const edited = { ...saved, voiceSignature: narrationSignature(saved),
      captions: [saved.captions[0], { ...saved.captions[1], text: "Changed" }] };
    const spoken = pcm(400);
    const calls: string[] = [];
    await regenerateWithSpeech(edited, output, log, new AbortController().signal, async (text) => {
      calls.push(text);
      return spoken;
    });
    assert.deepEqual(calls, ["Changed"]);
    const audio = wavPcm(await readFile(output));
    assert.deepEqual(audio.subarray(0, 2_000 * 48), original.subarray(0, 2_000 * 48));
    assert.deepEqual(audio.subarray(2_000 * 48, 2_400 * 48), spoken);
    assert.deepEqual(audio.subarray(2_400 * 48), Buffer.alloc(600 * 48));
  });
});

test("regenerated demo narration cannot extend into the outro", integration, async () => {
  await fixture(async (_directory, output) => {
    const input = {
      ...project, durationMs: 4_000,
      captions: [{ startMs: 2_500, endMs: 2_900, text: "Last demo caption" }],
      storyTimeline: { demoStartMs: 1_000, demoDurationMs: 2_000, scenes: [] },
    };
    const signal = new AbortController().signal;
    await assert.rejects(regenerateWithSpeech(input, output, log, signal, async () => pcm(700)), /cannot fit/u);
    const next = await regenerateWithSpeech(input, output, log, signal, async () => pcm(450));
    assert.equal(next.captions[0].endMs, 2_950);
    assert.equal(next.audioStartMs, 1_000);
    assert.equal(next.audioTrimMs, 1_000);
    assert.equal(next.audioDurationMs, 2_000);
    const audio = wavPcm(await readFile(output));
    assert.deepEqual(audio.subarray(2_500 * 48, 2_950 * 48), pcm(450));
    assert.deepEqual(audio.subarray(3_000 * 48), Buffer.alloc(1_000 * 48));
  });
});

test("publishes captions that fit and keeps old narration for one that does not", integration, async () => {
  await fixture(async (directory, output) => {
    const original = pcm(3_000);
    await writeFile(join(directory, "original.pcm"), original);
    execFileSync("ffmpeg", ["-v", "error", "-f", "s16le", "-ar", "24000", "-ac", "1",
      "-i", join(directory, "original.pcm"), "-c:a", "pcm_s16le", join(directory, "original.wav")]);
    await rm(join(directory, "original.pcm"));
    const saved = { ...project, audioStartMs: 0, audioTrimMs: 0, audioDurationMs: 3_000,
      captions: [{ startMs: 500, endMs: 900, text: "First" }, { startMs: 2_000, endMs: 2_700, text: "Second" }] };
    const edited = { ...saved, voiceSignature: narrationSignature(saved),
      captions: [{ ...saved.captions[0], text: "Too long" }, { ...saved.captions[1], text: "Changed" }] };
    const spoken = pcm(400);
    const next = await regenerateWithSpeech(edited, output, log, new AbortController().signal,
      async (text) => text === "Too long" ? pcm(2_000) : spoken);
    assert.match(next.failures?.join() ?? "", /Caption 1 \(500–900 ms\).*cannot fit/u);
    const audio = wavPcm(await readFile(output));
    assert.deepEqual(audio.subarray(0, 2_000 * 48), original.subarray(0, 2_000 * 48));
    assert.deepEqual(audio.subarray(2_000 * 48, 2_400 * 48), spoken);
    // The failed caption still differs from its narration, so the editor keeps it flagged.
    assert.notEqual(next.voiceSignature, narrationSignature(next));
    assert.deepEqual(JSON.parse(next.voiceSignature!), [[500, 900, "First"], [2_000, 2_700, "Changed"]]);
  });
});

test("keeps the previous take if a retimed regeneration only partially succeeds", integration, async () => {
  await fixture(async (directory, output) => {
    const source = join(directory, "original.wav");
    execFileSync("ffmpeg", ["-v", "error", "-f", "s16le", "-ar", "24000", "-ac", "1",
      "-i", "pipe:0", "-c:a", "pcm_s16le", source], { input: pcm(3_000) });
    const original = await readFile(source);
    const saved = { ...project, audioStartMs: 0, audioTrimMs: 0, audioDurationMs: 3_000,
      captions: [{ startMs: 500, endMs: 1_500, text: "First" }, { startMs: 2_000, endMs: 2_700, text: "Second" }] };
    const signal = new AbortController().signal;
    await writeFile(output, "previous draft");
    for (const captions of [
      // The failed cue moved entirely past its previous narration.
      [{ startMs: 1_525, endMs: 1_925, text: "Fails" }, { ...saved.captions[1], text: "Succeeds" }],
      // A successful replacement would overwrite part of the old audio another cue needs.
      [{ startMs: 500, endMs: 900, text: "Succeeds" }, { startMs: 1_000, endMs: 2_700, text: "Fails" }],
    ]) {
      const calls: string[] = [];
      await assert.rejects(regenerateWithSpeech({ ...saved, captions, voiceSignature: narrationSignature(saved) },
        output, log, signal, async (text) => {
          calls.push(text);
          if (text === "Fails") throw new Error("Speech service unavailable");
          return pcm(200);
        }), /No voice-over changes were published[\s\S]*Speech service unavailable/u);
      assert.deepEqual(calls, captions.map(({ text }) => text));
      assert.equal(await readFile(output, "utf8"), "previous draft");
      assert.deepEqual(await readFile(source), original);
    }
  });
});

test("fits speech using no more than 1.1× tempo after exhausting the gap", integration, async () => {
  await fixture(async (_directory, output) => {
    const input = { ...project, durationMs: 1_000, captions: [{ startMs: 0, endMs: 500, text: "Fit" }] };
    const messages: string[] = [];
    const speech = pcm(1_100);
    speech.fill(0, 1_050 * 48);
    const next = await regenerateWithSpeech(input, output, (line) => messages.push(line),
      new AbortController().signal, async () => speech);
    const audio = wavPcm(await readFile(output));
    assert.equal(audio.length, 1_000 * 48);
    assert.ok(audio.some((sample) => sample !== 0));
    assert.ok(next.captions[0].endMs > 900 && next.captions[0].endMs <= 1_000);
    assert.ok(messages.some((line) => line.includes("1.100×")));
    const successfulDraft = await readFile(output);
    // At the speed ceiling, ffmpeg's non-silent overshoot must fail rather than cut speech.
    await assert.rejects(regenerateWithSpeech(input, output, log,
      new AbortController().signal, async () => pcm(1_100)), /Caption 1.*exceeds the available window/u);
    assert.deepEqual(await readFile(output), successfulDraft);
    const slightlyLong = await regenerateWithSpeech(input, output, log,
      new AbortController().signal, async () => pcm(1_050));
    assert.ok(slightlyLong.captions[0].endMs <= 1_000);
  });
});

test("overlong or malformed speech flags the caption and preserves the old draft", async () => {
  await fixture(async (_directory, output) => {
    await writeFile(output, "previous audio");
    for (const speech of [pcm(1_651), Buffer.alloc(0), Buffer.alloc(3)]) {
      await assert.rejects(regenerateWithSpeech(project, output, log, new AbortController().signal,
        async () => speech), /Caption 1 \(500–900 ms\)/u);
      assert.equal(await readFile(output, "utf8"), "previous audio");
    }
  });
});

test("cancellation during synthesis preserves the output and removes staging", async () => {
  await fixture(async (directory, output) => {
    await writeFile(output, "previous audio");
    const controller = new AbortController();
    await assert.rejects(regenerateWithSpeech(project, output, log, controller.signal, async (_text, signal) => {
      assert.equal(signal, controller.signal);
      assert.equal((await readdir(directory)).filter((name) => name.startsWith(".voiceover-")).length, 1);
      controller.abort();
      return pcm(100);
    }), { name: "AbortError" });
    assert.equal(await readFile(output, "utf8"), "previous audio");
    await assert.rejects(regenerateWithSpeech(project, output, log, controller.signal,
      async () => { throw new Error("Should not synthesize"); }), { name: "AbortError" });
  });
});
