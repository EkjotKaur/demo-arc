import { constants } from "node:fs";
import { copyFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileSha256 } from "../story/clip-media.ts";
import { verifyStorySceneManifest } from "../story/create-manifest.ts";
import type { EditorProject, StoryTimelineScene } from "./project.ts";

export async function loadStoryTimelineInput(recording: string) {
  const { output, manifest, story } = await verifyStorySceneManifest(recording);
  const storyDir = dirname(output);
  const scenesById = new Map(Object.values(story.scenes).flat().map((scene) => [scene.id, scene]));
  const scenes = manifest.scenes.map(({ still, narration, clip, ...entry }) => {
    const storyboardScene = scenesById.get(entry.sceneId);
    if (!storyboardScene) throw new Error(`Verified story scene is missing from the storyboard: ${entry.sceneId}`);
    return {
      ...entry,
      still: resolve(storyDir, still),
      narration: resolve(storyDir, narration),
      clip: resolve(storyDir, clip),
      storyboardScene,
    };
  });
  return { manifestPath: output, story, scenes };
}

type StoryInput = Awaited<ReturnType<typeof loadStoryTimelineInput>>;

export async function assembleStoryTimeline(project: EditorProject, input: StoryInput, directory: string): Promise<EditorProject> {
  const scenes: StoryTimelineScene[] = [];
  let time = 0;
  let demoStartMs = 0;
  for (const [index, scene] of input.scenes.entries()) {
    if (scene.phase === "outro" && input.scenes[index - 1]?.phase !== "outro") {
      demoStartMs = time;
      time += project.durationMs;
    }
    const stem = `story-${index + 1}`;
    const video = `assets/${stem}.mp4`;
    const audio = `assets/${stem}.wav`;
    for (const [source, asset, digest] of [
      [scene.clip, video, scene.sha256.clip], [scene.narration, audio, scene.sha256.narration],
    ]) {
      const target = join(directory, asset);
      await copyFile(source, target, constants.COPYFILE_EXCL);
      if (await fileSha256(target) !== digest) throw new Error(`Story scene media changed while preparing ${stem}`);
    }
    // The editor uses integer-millisecond ranges; round up without cutting the last frame.
    const durationMs = Math.ceil(scene.clipDurationMs);
    scenes.push({
      phase: scene.phase, sceneId: scene.sceneId, startMs: time, durationMs,
      narrationDurationMs: scene.narrationDurationMs, video, audio, overlayText: scene.storyboardScene.overlayText,
    });
    time += durationMs;
  }
  const demoEndMs = demoStartMs + project.durationMs;
  const cursor = project.cursor.map((sample) => ({ ...sample, t: sample.t + demoStartMs }));
  const last = cursor.at(-1);
  if (last?.visible) {
    cursor.push({ ...last, t: demoEndMs, visible: false });
  }
  return {
    ...project,
    durationMs: time,
    audioStartMs: demoStartMs + project.audioStartMs,
    audioTrimMs: project.audioTrimMs,
    zooms: project.zooms.map((zoom) => ({
      ...zoom, startMs: zoom.startMs + demoStartMs, endMs: zoom.endMs + demoStartMs,
      actionMs: zoom.actionMs + demoStartMs,
      focus: zoom.focus.map((point) => ({ ...point, t: point.t + demoStartMs })),
    })),
    captions: project.captions.map((cue) => ({
      ...cue, startMs: cue.startMs + demoStartMs, endMs: cue.endMs + demoStartMs,
    })),
    cursor,
    warnings: [
      ...project.warnings,
      ...(input.story.unresolvedContext.length ? ["Review the open story questions in story/story.json."] : []),
    ],
    storyTimeline: { demoStartMs, demoDurationMs: project.durationMs, scenes },
  };
}
