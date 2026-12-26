import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { extractAudio } from "./extract-audio.ts";

const run = promisify(execFile);

async function extract(recording: string) {
  const { output, durationMs } = await extractAudio(recording);
  const { stdout } = await run("ffmpeg", ["-v", "error", "-i", output, "-f", "s16le", "-"],
    { encoding: "buffer", maxBuffer: 1 << 24 });
  const samples = new Int16Array(stdout.buffer, stdout.byteOffset, stdout.length / 2);
  const loud = (sample: number) => Math.abs(sample) > 1_000;
  return { durationMs, samples, firstMs: samples.findIndex(loud) / 48, lastMs: samples.findLastIndex(loud) / 48 };
}

test("keeps the audio's start offset and matches the video length exactly", async () => {
  const recording = await mkdtemp(join(tmpdir(), "extract-audio-"));
  try {
    // 1 s of video from 0; a tone that starts 250 ms later and runs 0.5 s past the video.
    await run("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=black:s=64x64:r=25:d=1",
      "-itsoffset", "0.25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.25",
      "-map", "0:v", "-map", "1:a", "-c:v", "libvpx", "-c:a", "libopus", join(recording, "recording.webm"),
    ]);
    const { durationMs, samples, firstMs } = await extract(recording);
    assert.equal(durationMs, 1_000);
    assert.equal(samples.length, 48_000);
    assert.ok(Math.abs(firstMs - 250) < 15, `first sound at ${firstMs} ms`);
  } finally {
    await rm(recording, { recursive: true, force: true });
  }
});

test("fills short mid-stream audio gaps so later speech keeps its time", async () => {
  const recording = await mkdtemp(join(tmpdir(), "extract-audio-"));
  try {
    // 500 ms of tone, then the timestamps jump 50 ms: the last sound belongs at ~550 ms.
    await run("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=black:s=64x64:r=25:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.5",
      "-map", "0:v", "-map", "1:a", "-c:v", "libvpx", "-c:a", "libopus",
      "-af", "asetpts='PTS+gte(T,0.25)*0.05/TB'", join(recording, "recording.webm"),
    ]);
    const { lastMs } = await extract(recording);
    assert.ok(Math.abs(lastMs - 550) < 15, `last sound at ${lastMs} ms`);
  } finally {
    await rm(recording, { recursive: true, force: true });
  }
});
