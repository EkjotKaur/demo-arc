// Build an editor project from the recording, zoom suggestions, and final voice-over.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { build } from "esbuild";
import { compositionHtml } from "./composition.ts";
import { narrationSignature, readCaptions, readCursor, readZooms, type EditorProject } from "./project.ts";
import { assembleStoryTimeline, loadStoryTimelineInput } from "./story-input.ts";

const run = promisify(execFile);

async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

// Measure the requested track itself, not the combined container duration.
async function probe(path: string, kind: "video" | "audio") {
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-select_streams", kind === "video" ? "v:0" : "a:0",
    "-show_entries", "stream=width,height:packet=pts_time,duration_time", "-of", "json", path,
  ], { maxBuffer: 64 * 1024 * 1024 });
  const data: {
    streams?: { width?: number; height?: number }[];
    packets?: { pts_time?: string; duration_time?: string }[];
  } = JSON.parse(stdout);
  const stream = data.streams?.[0];
  if (!stream) throw new Error(`Missing ${kind} track in ${path}`);
  let end = 0;
  for (const packet of data.packets ?? []) {
    const time = Number(packet.pts_time);
    const duration = Number(packet.duration_time);
    if (Number.isFinite(time)) end = Math.max(end, time + (duration > 0 ? duration : 0));
  }
  if (!Number.isFinite(end) || end <= 0) throw new Error(`Cannot determine ${kind} track duration: ${path}`);
  return { durationMs: Math.round(end * 1_000), width: stream.width, height: stream.height };
}

export async function prepareEditor(
  recording: string,
  options: { captions?: string; withStory?: boolean; audioOffsetMs?: number } = {},
) {
  const output = join(recording, options.withStory ? "step-5-story-editor" : "step-5-editor");
  if (await exists(output)) {
    throw new Error(`Editor project already exists: ${output}. Keep it to preserve your edits, or rename it before preparing again.`);
  }
  const story = options.withStory ? await loadStoryTimelineInput(recording) : undefined;
  const audioFile = join(recording, "step-4-generate-voiceover", "voiceover.wav");
  if (!(await exists(audioFile))) throw new Error(`Missing final voice-over: ${audioFile}. Complete Step 4 first.`);
  const videoFile = join(recording, "recording.webm");
  const [video, audio, zoomsInput, pointerInput] = await Promise.all([
    probe(videoFile, "video"),
    probe(audioFile, "audio"),
    readFile(join(recording, "step-2-classify-zoom", "zoom-points.json"), "utf8").then(JSON.parse),
    readFile(join(recording, "pointer-events.json"), "utf8").then(JSON.parse),
  ]);
  if (!video.width || !video.height) {
    throw new Error("Video track has invalid dimensions");
  }
  const width = Math.ceil(video.width / 2) * 2;
  const height = Math.ceil(video.height / 2) * 2;
  // Step 0 already put the voice-over on the recording clock, so it starts with the video.
  const offset = options.audioOffsetMs ?? 0;
  if (!Number.isSafeInteger(offset)) throw new Error("Audio offset must be an integer number of milliseconds");
  const audioStartMs = Math.max(0, offset);
  const audioTrimMs = Math.max(0, -offset);
  if (audioStartMs >= video.durationMs || audioTrimMs >= audio.durationMs) {
    throw new Error("Audio offset places the entire voice-over outside the video");
  }
  if (offset + audio.durationMs > video.durationMs + 80) {
    throw new Error("The voice-over outlasts the video; rerun steps 0 to 4 for this recording.");
  }
  const captionsFile = options.captions ?? join(dirname(audioFile), "voiceover.srt");
  const captions = await exists(captionsFile)
    ? readCaptions(await readFile(captionsFile, "utf8"), audio.durationMs)
    : [];
  if (options.captions && !captions.length) throw new Error(`Captions file not found: ${captionsFile}`);
  const { samples, incomplete } = readCursor(pointerInput, video.durationMs);
  const warnings = [
    ...(incomplete ? ["Pointer coverage is incomplete. Cursor highlights stop where tracking ends."] : []),
    ...(!samples.some((sample) => sample.visible) ? ["No usable pointer positions; cursor highlights are unavailable."] : []),
    ...(!captions.length ? ["Captions are unavailable. Transcribe the final voiceover.wav locally and pass --captions <file.srt>."] : []),
  ];
  const demo: EditorProject = {
    width, height, durationMs: video.durationMs,
    audioStartMs, audioTrimMs,
    audioDurationMs: Math.min(audio.durationMs - audioTrimMs, video.durationMs - audioStartMs),
    zooms: readZooms(zoomsInput, video.durationMs),
    captions: captions.map((cue) => ({
      ...cue, startMs: Math.max(0, cue.startMs + offset), endMs: Math.min(video.durationMs, cue.endMs + offset),
    }))
      .filter((cue) => cue.endMs > cue.startMs),
    cursor: samples, warnings,
  };
  const scratch = await mkdtemp(join(recording, ".editor-"));
  try {
    const assets = join(scratch, "assets");
    await mkdir(assets);
    const project = story ? await assembleStoryTimeline(demo, story, scratch) : demo;
    project.revision = 0;
    project.voiceSignature = narrationSignature(project);
    // Drop the original microphone track entirely, including in the review asset.
    await run("ffmpeg", [
      "-v", "error", "-nostdin", "-i", videoFile, "-map", "0:v:0", "-an",
      "-vf", `scale=${width}:${height},setsar=1`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "fast", "-crf", "18",
      "-force_key_frames", "expr:gte(t,n_forced)",
      "-fps_mode", "passthrough", "-movflags", "+faststart", join(assets, "screen.mp4"),
    ], { maxBuffer: 1024 * 1024 });
    await copyFile(audioFile, join(assets, "voiceover.wav"), constants.COPYFILE_EXCL);
    const animation = await build({
      entryPoints: [fileURLToPath(new URL("./animation.ts", import.meta.url))],
      bundle: true, format: "esm", platform: "browser", target: "es2022", write: false,
      legalComments: "eof",
    });
    await Promise.all([
      writeFile(join(scratch, "animation.js"), animation.outputFiles[0].contents),
      writeFile(join(scratch, "index.html"), compositionHtml(project)),
      writeFile(join(scratch, "project.json"), `${JSON.stringify(project, null, 2)}\n`),
      writeFile(join(scratch, "EDITING.txt"), [
        "DemoArc - final review in the local DemoArc editor",
        "",
        "Open with: npm --prefix processing run editor -- <this folder>",
        "Preview first, then Edit video. Draft changes do not process or reload the video.",
        "Select a timeline caption/effect to edit it. Drag clips/edges or enter exact times.",
        "Choose Zoom, Pan, Spotlight or Fade and customize focus, strength, transition and easing.",
        "Cursor highlights add to the recorded pointer; they do not replace it.",
        "When captions are present: enable Captions, select one of six styles, and choose placement.",
        "Apply changes saves the whole draft to project.json and updates the preview once.",
        ...(story ? ["Edit intro and outro overlays in Story overlays. Clear the text to hide it."] : []),
        "Regenerate voice explicitly rebuilds all caption narration using Amazon Polly Tiffany.",
        "Configure AWS_REGION and AWS credentials with polly:SynthesizeSpeech permission.",
        "Polly sends caption text to AWS and incurs charges; all other editing/rendering stays local.",
        "Export video renders <recording name>.mp4 into this folder.",
        "",
        ...project.warnings.map((warning) => `NOTE: ${warning}`),
        "",
      ].join("\n")),
    ]);
    // An existing editor directory is never overwritten, even if created during preparation.
    if (await exists(output)) throw new Error(`Editor project was created concurrently: ${output}`);
    await rename(scratch, output);
    return { output, project };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const usage = "Usage: npm --prefix processing run step-5-prepare-editor -- <recording-folder> " +
    "[--verify-story | [--with-story] [--captions <final-audio.srt>] [--audio-offset-ms <integer>]]";
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean" }, captions: { type: "string" }, "verify-story": { type: "boolean" },
      "with-story": { type: "boolean" }, "audio-offset-ms": { type: "string" },
    },
  });
  if (values.help) return console.log(usage);
  if (positionals.length !== 1) throw new Error(usage);
  const base = process.env.INIT_CWD ?? process.cwd();
  const recording = resolve(base, positionals[0]);
  if (!(await stat(recording)).isDirectory()) throw new Error("Expected an extracted recording folder");
  if (values["verify-story"]) {
    if (values["with-story"] || values.captions !== undefined || values["audio-offset-ms"] !== undefined) throw new Error(usage);
    const { manifestPath, story, scenes } = await loadStoryTimelineInput(recording);
    if (story.unresolvedContext.length) {
      console.warn(`Warning: ${story.unresolvedContext.length} open review questions remain in story.json.`);
    }
    console.log(`Verified ${scenes.length} story scenes from ${manifestPath}. No editor project was created.`);
    return;
  }
  const { output, project } = await prepareEditor(recording, {
    captions: values.captions ? resolve(base, values.captions) : undefined,
    withStory: values["with-story"],
    audioOffsetMs: values["audio-offset-ms"] === undefined ? undefined : Number(values["audio-offset-ms"]),
  });
  console.log(`Prepared ${output} (${project.zooms.length} zooms, ${project.captions.length} caption cues).`);
  project.warnings.forEach((warning) => console.warn(warning));
  console.log(`Open with: npm --prefix processing run editor -- ${JSON.stringify(output)}`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`Editor preparation failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
