import { execFile } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { PollyClient } from "@aws-sdk/client-polly";
import { synthesize } from "../step-4-generate-voiceover/generate-voiceover.ts";
import {
  CLIP_INDEX, clipEvidence, clipFiles, FPS, measureNarration, narrationFrameCount, SAMPLE_RATE, sceneNarration,
} from "./clip-media.ts";
import { loadSavedStory } from "./load-saved-story.ts";
import { readStoryStills } from "./still-index.ts";

const USAGE = "Usage: npm --prefix processing run generate-story-clips -- <recording-folder>";
const run = promisify(execFile);
const ffmpeg = (cwd: string, ...args: string[]) => run("ffmpeg", ["-v", "error", "-nostdin", ...args], { cwd });

export async function createStoryClips(
  recording: string, generate?: (text: string) => Promise<Buffer>,
) {
  const story = await loadSavedStory(recording);
  const storyDir = join(resolve(recording), "story");
  if (!(await lstat(storyDir)).isDirectory()) {
    throw new Error(`Cannot write story clips: ${storyDir} must be a directory, not a symlink.`);
  }
  const { entries } = await readStoryStills(storyDir, story);
  const output = join(storyDir, "clips");
  try {
    await mkdir(output);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(`Story clips already exist: ${output}. Keep them or rename the folder before generating again.`, { cause: error });
    }
    throw error;
  }

  let scratch: string | undefined;
  let client: PollyClient | undefined;
  const published: string[] = [];
  try {
    scratch = await mkdtemp(join(output, ".clips-"));
    const scenes = [];
    const evidence = [];
    for (const entry of entries) {
      const { phase, scene, stem, file, still } = entry;
      try {
        await writeFile(join(scratch, file), still);
        // Image tools can interpret a percent sequence in an input or output filename.
        await run("magick", [file, "still.png"], { cwd: scratch });
        const narration = sceneNarration(scene);
        const speech = generate ? await generate(narration) : await synthesize(narration, client ??= new PollyClient({}));
        if (!speech.length) throw new Error("Synthesizer returned empty audio");
        await writeFile(join(scratch, "speech.ogg"), speech);
        const { audio, video } = clipFiles(stem);
        const wav = join(scratch, audio);
        await ffmpeg(scratch, "-f", "ogg", "-i", "speech.ogg", "-map", "0:a:0",
          "-ar", String(SAMPLE_RATE), "-ac", "1", "-c:a", "pcm_s16le", audio);
        const samples = await measureNarration(wav);
        const frames = narrationFrameCount(samples);
        // Cover the full narration using whole video frames, with no audio trim or tempo change.
        const motion = `scale=2560:1440,zoompan=z='1+0.06*on/${Math.max(1, frames - 1)}'` +
          `:x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=${frames}:s=1280x720:fps=${FPS},setsar=1`;
        await ffmpeg(scratch, "-i", "still.png", "-i", audio, "-map", "0:v:0", "-map", "1:a:0", "-vf", motion,
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movie_timescale", String(SAMPLE_RATE),
          "-movflags", "+faststart", video);
        scenes.push({ phase, sceneId: scene.id, audio, video, durationMs: samples * 1_000 / SAMPLE_RATE });
        evidence.push(await clipEvidence(scratch, entry, samples));
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        const detail = "code" in error && error.code === "ENOENT" ?
          "Install ImageMagick (magick), ffmpeg and ffprobe, and check the scene files." : error.message;
        throw new Error(`Cannot generate clip ${stem}: ${detail}`, { cause: error });
      }
    }
    const index = { version: 1, recordingId: story.recordingId, scenes: evidence };
    await writeFile(join(scratch, CLIP_INDEX), `${JSON.stringify(index, null, 2)}\n`, { flag: "wx" });
    for (const file of [...scenes.flatMap(({ audio, video }) => [audio, video]), CLIP_INDEX]) {
      const target = join(output, file);
      await link(join(scratch, file), target);
      published.push(target);
    }
    await rm(scratch, { recursive: true });
    return { output, scenes, unresolvedContext: story.unresolvedContext };
  } catch (error) {
    try {
      if (scratch) await rm(scratch, { recursive: true, force: true });
      for (const path of published) await unlink(path);
      await rmdir(output);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Cannot generate or clean up story clips in ${output}`);
    }
    throw error;
  } finally {
    client?.destroy();
  }
}

export async function runStoryClipsCommand(args: string[], cwd: string) {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, options: { help: { type: "boolean" } },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (positionals.length !== 1 || !positionals[0].trim()) throw new Error(USAGE);
  const result = await createStoryClips(resolve(cwd, positionals[0]));
  if (result.unresolvedContext.length) {
    console.warn("Warning: The storyboard has open context or persona questions. Review them before production.");
  }
  console.log(`Wrote ${result.scenes.length} narrated motion clips and WAV files to ${result.output}`);
}

if (import.meta.main) {
  runStoryClipsCommand(process.argv.slice(2), process.env.INIT_CWD ?? process.cwd())
    .catch((error: unknown) => {
      console.error(`Story clip generation failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
