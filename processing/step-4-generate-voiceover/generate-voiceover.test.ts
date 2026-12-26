import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PollyClient, SynthesizeSpeechCommand } from "@aws-sdk/client-polly";
import { rewriteLine } from "../step-3-rewrite-script/rewrite-script.ts";
import { generateVoiceover, readScript, synthesize } from "./generate-voiceover.ts";

const script = {
  timeUnit: "ms", timeOrigin: "recording", durationMs: 3_000,
  segments: [
    { id: 1, startMs: 250, endMs: 1_250, originalText: "Um, open Reports.", text: "Open Reports." },
    { id: 2, startMs: 1_500, endMs: 2_500, originalText: "Pick a date.", text: "Select a date." },
  ],
};

function ffmpeg(...args: string[]) {
  return execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { maxBuffer: 8 * 1024 * 1024 });
}
// Speech padded with 0.3 s of silence on each side, like the speech model's clips.
const tone = (seconds: number) => ffmpeg("-f", "lavfi", "-i",
  `sine=frequency=220:sample_rate=24000:duration=${seconds}`, "-af", "adelay=300,apad=pad_dur=0.3",
  "-c:a", "pcm_s16le", "-f", "wav", "pipe:1");

test("validates segments against the video length", () => {
  assert.equal(readScript(script).segments.length, 2);
  const [first, second] = script.segments;
  for (const segments of [
    [first, { ...second, startMs: 1_000 }],
    [first, { ...second, id: 1 }],
    [first, { ...second, endMs: 3_001 }],
  ]) {
    assert.throws(() => readScript({ ...script, segments }), /Step 3 segment/);
  }
});

test("requests Polly generative Tiffany speech and rejects missing or empty audio", async () => {
  let input: unknown;
  const client = (audio?: Uint8Array) => ({ send: async (command: SynthesizeSpeechCommand) => {
    input = command.input;
    return audio ? { AudioStream: { transformToByteArray: async () => audio } } : {};
  } }) as unknown as PollyClient;
  assert.deepEqual(await synthesize("Which platform?", client(new Uint8Array([1, 2]))), Buffer.from([1, 2]));
  assert.deepEqual(input, {
    Engine: "generative", VoiceId: "Tiffany", OutputFormat: "ogg_vorbis",
    SampleRate: "24000", TextType: "text", Text: "Which platform?",
  });
  await assert.rejects(() => synthesize("x", client()), /no audio/);
  await assert.rejects(() => synthesize("x", client(new Uint8Array())), /empty audio/);
});

test("decodes Polly Ogg Vorbis before fitting speech to the original slot", async () => {
  const recording = await mkdtemp(join(tmpdir(), "demo-arc-polly-ogg-"));
  try {
    await mkdir(join(recording, "step-3-rewrite-script"));
    await writeFile(join(recording, "step-3-rewrite-script", "script.json"), JSON.stringify({
      timeUnit: "ms", timeOrigin: "recording", durationMs: 2_000,
      segments: [{ id: 1, startMs: 500, endMs: 1_500, originalText: "Open Reports.", text: "Open Reports." }],
    }));
    const ogg = ffmpeg("-f", "lavfi", "-i", "sine=frequency=220:sample_rate=24000:duration=1",
      "-ac", "2", "-c:a", "vorbis", "-strict", "-2", "-f", "ogg", "pipe:1");
    const result = await generateVoiceover(recording, { gateway: "test-key" }, async () => ogg, async () => {
      throw new Error("a one-second sample should fit without rewriting");
    });
    const audio = ffmpeg("-i", result.output, "-ar", "24000", "-ac", "1", "-f", "s16le", "pipe:1");
    assert.equal(audio.length, 2_000 * 24_000 * 2 / 1_000);
    assert.ok(audio.subarray(500 * 48, 1_500 * 48).some((sample) => sample !== 0));
    assert.equal(audio.subarray(0, 500 * 48).some((sample) => sample !== 0), false);
    assert.equal(audio.subarray(1_500 * 48).some((sample) => sample !== 0), false);
  } finally {
    await rm(recording, { recursive: true, force: true });
  }
});

test("rewrites off-pace lines into the script, speeds up long ones, and pauses after short ones", async () => {
  const recording = await mkdtemp(join(tmpdir(), "demo-arc-voiceover-"));
  try {
    await mkdir(join(recording, "step-3-rewrite-script"));
    const scriptPath = join(recording, "step-3-rewrite-script", "script.json");
    await writeFile(scriptPath, JSON.stringify(script));
    // Line 1 stays too long through both rewrites; line 2 is too short and its last take is shortest.
    const takes: Record<string, number> = {
      "Open Reports.": 1.8, "Open Reports v2": 1.7, "Open Reports v3": 1.6,
      "Select a date.": 0.3, "Select a date. v2": 0.45, "Select a date. v2 v3": 0.4,
    };
    const rewrites: Parameters<typeof rewriteLine>[0][] = [];
    const keys = { gateway: "gateway-key" };
    const { output, rates, rewritten, warnings } = await generateVoiceover(recording, keys, async (text) => {
      return tone(takes[text]);
    }, async (line, key) => {
      assert.equal(key, "gateway-key");
      rewrites.push(line);
      return line.text === "Open Reports." ? "Open Reports v2" : line.text === "Open Reports v2"
        ? "Open Reports v3" : `${line.text} v${line.text.endsWith("v2") ? 3 : 2}`;
    });

    assert.equal(rewrites.length, 4);
    // The rewrite sees only the speech length: 1.8 s, not 2.4 s with the padding.
    const first = rewrites.find(({ text }) => text === "Open Reports.")!;
    assert.deepEqual({ ...first, spokenMs: 0 },
      { originalText: "Um, open Reports.", text: "Open Reports.", slotMs: 1_000, spokenMs: 0 });
    assert.ok(Math.abs(first.spokenMs - 1_800) <= 5);
    assert.equal(rewritten, 2);
    assert.ok(Math.abs(rates.get(1)! - 1.6) < 0.01);
    assert.ok(Math.abs(rates.get(2)! - 0.4) < 0.01);
    const saved = JSON.parse(await readFile(scriptPath, "utf8"));
    assert.deepEqual(saved.segments.map(({ text }: { text: string }) => text), ["Open Reports v3", "Select a date. v2 v3"]);
    assert.equal(saved.segments[0].originalText, "Um, open Reports.");
    const report = JSON.parse(await readFile(warnings, "utf8"));
    assert.deepEqual(report.segments.map(({ segmentId, rate, text }: { segmentId: number; rate: number; text: string }) =>
      [segmentId, rate, text]), [[1, 1.6, "Open Reports v3"]]);
    const audio = ffmpeg("-i", output, "-f", "s16le", "pipe:1");
    assert.equal(audio.length, 3 * 24_000 * 2);
    const loud = (from: number, to: number) =>
      Math.max(...Array.from({ length: (to - from) * 24 }, (_, i) => Math.abs(audio.readInt16LE((from * 24 + i) * 2))));
    assert.equal(loud(0, 250), 0);
    assert.ok(loud(300, 1_200) > 1_000);
    assert.equal(loud(1_250, 1_500), 0);
    // 0.4 s slowed to at most 0.9x lasts ~0.44 s; the rest of the slot is a pause.
    assert.ok(loud(1_550, 1_900) > 1_000);
    assert.equal(loud(2_000, 3_000), 0);

    const before = ffmpeg("-i", output, "-f", "s16le", "pipe:1");
    await assert.rejects(() => generateVoiceover(recording, keys, async () => {
      throw new Error("provider unavailable");
    }), /provider unavailable/);
    assert.deepEqual(ffmpeg("-i", output, "-f", "s16le", "pipe:1"), before);

    let calls = 0;
    const fitting = await generateVoiceover(recording, keys, async () => (calls++, tone(1.05)), async () => {
      throw new Error("lines that fit are not rewritten");
    });
    assert.equal(calls, 2);
    assert.equal(fitting.rewritten, 0);
    await assert.rejects(() => access(warnings), /ENOENT/);
  } finally {
    await rm(recording, { recursive: true, force: true });
  }
});
