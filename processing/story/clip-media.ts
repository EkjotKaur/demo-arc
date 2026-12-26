import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { StoryScene } from "./contract.ts";
import { isRecord } from "./validate-story.ts";

export const SAMPLE_RATE = 24_000;
export const FPS = 30;
export const CLIP_INDEX = "clip-index.json";
const run = promisify(execFile);
const sha256 = (contents: string | Buffer) => createHash("sha256").update(contents).digest("hex");

export const sceneNarration = (scene: StoryScene) => scene.narration.map(({ text }) => text.trim()).join(" ");
export const clipFiles = (stem: string) => ({ audio: `${stem}.wav`, video: `${stem}.mp4` });
export const narrationFrameCount = (samples: number) => Math.ceil(samples * FPS / SAMPLE_RATE);

export async function fileSha256(path: string) {
  if (!(await lstat(path)).isFile()) throw new Error(`Expected a regular clip asset: ${path}`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function clipEvidence(
  directory: string,
  entry: { phase: "intro" | "outro"; scene: StoryScene; stem: string; still: Buffer },
  narrationSamples: number,
) {
  const { audio, video } = clipFiles(entry.stem);
  const [wavSha256, mp4Sha256] = await Promise.all([
    fileSha256(join(directory, audio)), fileSha256(join(directory, video)),
  ]);
  return {
    phase: entry.phase, sceneId: entry.scene.id, narrationSamples,
    narrationSha256: sha256(sceneNarration(entry.scene)), stillSha256: sha256(entry.still),
    wavSha256, mp4Sha256,
  };
}

async function probeStreams(path: string) {
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-show_entries",
    "stream=codec_type,codec_name,width,height,avg_frame_rate,nb_frames,duration_ts,time_base,start_pts,channels",
    "-of", "json", path,
  ]);
  const result: unknown = JSON.parse(stdout);
  if (!isRecord(result) || !Array.isArray(result.streams) || !result.streams.every(isRecord)) {
    throw new Error(`Invalid audio/video probe response for ${path}`);
  }
  return result.streams;
}

function audioSamples(stream: Record<string, unknown> | undefined, codec: string) {
  if (stream?.codec_type !== "audio" || stream.codec_name !== codec || stream.channels !== 1 ||
    stream.time_base !== `1/${SAMPLE_RATE}` ||
    typeof stream.duration_ts !== "number" || !Number.isSafeInteger(stream.duration_ts) || stream.duration_ts <= 0) {
    return undefined;
  }
  return stream.duration_ts;
}

export async function measureNarration(path: string) {
  const streams = await probeStreams(path);
  const samples = audioSamples(streams[0], "pcm_s16le");
  if (streams.length !== 1 || samples === undefined) {
    throw new Error(`Expected one measurable mono PCM narration track in ${path}`);
  }
  return samples;
}

export async function measureClip(path: string, narrationSamples: number) {
  const streams = await probeStreams(path);
  const video = streams.find(({ codec_type }) => codec_type === "video");
  const audio = streams.find(({ codec_type }) => codec_type === "audio");
  const frames = narrationFrameCount(narrationSamples);
  const [numerator, denominator] = typeof video?.time_base === "string" ?
    video.time_base.split("/").map(Number) : [];
  if (streams.length !== 2 || video?.codec_name !== "h264" ||
    video.width !== 1280 || video.height !== 720 || video.avg_frame_rate !== `${FPS}/1` ||
    video.start_pts !== 0 || audio?.start_pts !== 0 || audioSamples(audio, "aac") !== narrationSamples ||
    Number(video.nb_frames) !== frames || typeof video.duration_ts !== "number" ||
    !(numerator > 0) || !(denominator > 0) ||
    video.duration_ts * numerator * FPS !== frames * denominator) {
    throw new Error(`Clip streams or duration do not match the narration: ${path}`);
  }
  return video.duration_ts * numerator * 1_000 / denominator;
}
