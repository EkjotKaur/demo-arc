// Step 0: extract the narration from recording.webm on the video's clock so every later step
// shares one timeline. The extension records audio and video in one file, so their timestamps
// already agree; this only turns them into a gap-free WAV that starts at video time 0.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const SAMPLE_RATE = 48_000;

// The video track defines the final timeline; the container and audio track can run longer.
export async function videoEndMs(file: string) {
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", file,
  ], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
  let end = 0;
  for (const line of stdout.trim().split("\n")) {
    const [pts, duration] = line.split(",").map(Number.parseFloat);
    if (Number.isFinite(pts)) end = Math.max(end, pts + (duration > 0 ? duration : 0));
  }
  if (end <= 0) throw new Error(`Could not determine the video track end: ${file}`);
  return end * 1_000;
}

export async function extractAudio(recording: string) {
  const video = join(recording, "recording.webm");
  const samples = Math.round((await videoEndMs(video)) * SAMPLE_RATE / 1_000);
  const outputDir = join(recording, "step-0-extract-audio");
  await mkdir(outputDir, { recursive: true });
  const scratch = await mkdtemp(join(outputDir, ".extract-"));
  const output = join(outputDir, "narration.wav");
  try {
    const draft = join(scratch, "narration.wav");
    // -copyts keeps the audio's own start time; aresample then pads or trims to video time 0 and
    // fills every gap over 1 ms (the default only fills gaps over 100 ms), and apad/atrim make
    // the length match the video exactly.
    await run("ffmpeg", [
      "-v", "error", "-y", "-copyts", "-i", video, "-map", "0:a:0",
      "-af", `aresample=${SAMPLE_RATE}:async=1:min_hard_comp=0.001:first_pts=0,aformat=channel_layouts=mono,` +
        `apad=whole_len=${samples},atrim=end_sample=${samples}`,
      "-c:a", "pcm_s16le", draft,
    ], { timeout: 300_000 });
    await rename(draft, output);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return { output, durationMs: samples * 1_000 / SAMPLE_RATE };
}

async function main() {
  const usage = "Usage: npm --prefix processing run step-0-extract-audio -- <recording-folder>";
  const [folder, ...extra] = process.argv.slice(2);
  if (folder === "--help" && !extra.length) {
    console.log(usage);
    return;
  }
  if (!folder || folder.startsWith("-") || extra.length) throw new Error(usage);
  const recording = resolve(process.env.INIT_CWD ?? process.cwd(), folder);
  const { output, durationMs } = await extractAudio(recording);
  console.log(`Wrote ${output} (${(durationMs / 1_000).toFixed(3)} s)`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`Audio extraction failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
