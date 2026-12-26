import { link, lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { CLIP_INDEX, clipEvidence, clipFiles, measureClip, measureNarration, SAMPLE_RATE } from "./clip-media.ts";
import { loadSavedStory } from "./load-saved-story.ts";
import { readJson } from "./prepare-input.ts";
import { readStoryStills } from "./still-index.ts";

const USAGE = "Usage: npm --prefix processing run package-story-scenes -- <recording-folder> [--verify]";

function existingManifest(path: string) {
  return new Error(`Story scene manifest already exists: ${path}. Rename it before packaging again.`);
}

async function lstatIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function manifestLocation(recording: string) {
  if (!recording.trim()) throw new Error("Expected a recording folder path");
  const folder = resolve(recording);
  const storyDir = join(folder, "story");
  if (!(await lstat(storyDir)).isDirectory()) throw new Error(`Expected a real story directory: ${storyDir}`);
  return { folder, storyDir, output: join(storyDir, "scene-manifest.json") };
}

async function buildManifest(folder: string, storyDir: string) {
  if (!(await lstat(join(storyDir, "story.json"))).isFile()) throw new Error("Expected a regular storyboard file");
  const story = await loadSavedStory(folder);
  const { entries, index } = await readStoryStills(storyDir, story);
  const clips = join(storyDir, "clips");
  if (!(await lstat(clips)).isDirectory()) throw new Error(`Expected a real story clips directory: ${clips}`);
  const clipIndexPath = join(clips, CLIP_INDEX);
  if (!(await lstatIfPresent(clipIndexPath))?.isFile()) {
    throw new Error(`Missing or invalid clip index: ${clipIndexPath}. Regenerate story clips.`);
  }
  const savedIndex = await readJson(clipIndexPath, "story clip index");
  const evidence = [];
  const scenes = [];
  for (const entry of entries) {
    const { audio, video } = clipFiles(entry.stem);
    const wav = join(clips, audio);
    const mp4 = join(clips, video);
    for (const path of [wav, mp4]) {
      if (!(await lstat(path)).isFile()) throw new Error(`Expected a regular clip asset: ${path}`);
    }
    const samples = await measureNarration(wav);
    const measured = await clipEvidence(clips, entry, samples);
    evidence.push(measured);
    scenes.push({
      phase: entry.phase, sceneId: entry.scene.id,
      still: `stills/${entry.file}`, narration: `clips/${audio}`, clip: `clips/${video}`,
      narrationDurationMs: samples * 1_000 / SAMPLE_RATE,
      clipDurationMs: await measureClip(mp4, samples),
      sha256: {
        narrationText: measured.narrationSha256, still: measured.stillSha256,
        narration: measured.wavSha256, clip: measured.mp4Sha256,
      },
    });
  }
  if (!isDeepStrictEqual(savedIndex, { version: 1, recordingId: story.recordingId, scenes: evidence })) {
    throw new Error("Story clips do not match the current narration, stills, or clip index. Regenerate story clips.");
  }
  const manifest = {
    version: 1 as const, recordingId: story.recordingId, storyboard: "story.json",
    renderer: index.renderer,
    characterReference: index.characterReference ? `stills/${index.characterReference}` : null,
    scenes,
  };
  return { manifest, story };
}

export async function createStorySceneManifest(recording: string) {
  const { folder, storyDir, output } = await manifestLocation(recording);
  if (await lstatIfPresent(output)) throw existingManifest(output);
  const { manifest, story } = await buildManifest(folder, storyDir);
  const scratch = await mkdtemp(join(storyDir, ".manifest-"));
  const draft = join(scratch, "scene-manifest.json");
  try {
    await writeFile(draft, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    try {
      await link(draft, output);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") throw existingManifest(output);
      throw error;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return { output, manifest, unresolvedContext: story.unresolvedContext };
}

export async function verifyStorySceneManifest(recording: string) {
  const { folder, storyDir, output } = await manifestLocation(recording);
  if (!(await lstatIfPresent(output))?.isFile()) throw new Error(`Missing or invalid scene manifest: ${output}`);
  const saved = await readJson(output, "story scene manifest");
  // Rebuild from fixed paths so unverified manifest strings are never used to open files.
  const { manifest, story } = await buildManifest(folder, storyDir);
  if (!isDeepStrictEqual(saved, manifest)) {
    throw new Error(`Story scene manifest is stale or invalid: ${output}. Rename it and package the current assets again.`);
  }
  return { output, manifest, story, unresolvedContext: story.unresolvedContext };
}

if (import.meta.main) {
  async function main() {
    const { positionals, values } = parseArgs({
      args: process.argv.slice(2), allowPositionals: true,
      options: { help: { type: "boolean" }, verify: { type: "boolean" } },
    });
    if (values.help) {
      console.log(USAGE);
      return;
    }
    if (positionals.length !== 1 || !positionals[0].trim()) throw new Error(USAGE);
    const recording = resolve(process.env.INIT_CWD ?? process.cwd(), positionals[0]);
    const { output, manifest, unresolvedContext } = await (values.verify
      ? verifyStorySceneManifest(recording) : createStorySceneManifest(recording));
    if (unresolvedContext.length) {
      console.warn(`Warning: ${unresolvedContext.length} open review questions remain in story.json.`);
    }
    console.log(`${values.verify ? "Verified" : "Wrote"} ${output} (${manifest.scenes.length} verified scene clips)`);
  }
  main().catch((error: unknown) => {
    console.error(`Story scene packaging failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
