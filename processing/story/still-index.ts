import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Story } from "./contract.ts";
import { illustrateCharacter, illustrateScene } from "./illustrate-locally.ts";
import { readJson } from "./prepare-input.ts";
import { isRecord } from "./validate-story.ts";

const PHASES = ["intro", "outro"] as const;
export type StillRenderer = "local" | "firefly";

const sha256 = (contents: Buffer) => createHash("sha256").update(contents).digest("hex");

export function planStoryStills(story: Story, renderer: StillRenderer = "local") {
  const entries = PHASES.flatMap((phase) => story.scenes[phase].map((scene, index) => {
    const stem = `${phase}-${index + 1}`;
    return { phase, scene, stem, file: `${stem}.${renderer === "local" ? "svg" : "jpg"}` };
  }));
  const index = {
    storyboardVersion: story.version, recordingId: story.recordingId,
    renderer, characterReference: renderer === "local" ? "character.svg" : null,
    scenes: entries.map(({ phase, scene, file }) => ({ phase, sceneId: scene.id, file })),
  };
  return { entries, index };
}

export async function readStoryStills(storyDir: string, story: Story) {
  const stillsDir = join(storyDir, "stills");
  if (!(await lstat(stillsDir)).isDirectory()) throw new Error(`Expected a real stills directory: ${stillsDir}`);
  const indexPath = join(stillsDir, "scene-index.json");
  if (!(await lstat(indexPath)).isFile()) throw new Error(`Expected a regular story still index: ${indexPath}`);
  const savedIndex = await readJson(indexPath, "story still index");
  if (!isRecord(savedIndex) || (savedIndex.renderer !== "local" && savedIndex.renderer !== "firefly")) {
    throw new Error("Story still index has an invalid renderer");
  }
  const renderer = savedIndex.renderer;
  const { entries, index } = planStoryStills(story, renderer);
  async function readStill(file: string) {
    const path = join(stillsDir, file);
    if (!(await lstat(path)).isFile()) throw new Error(`Expected a regular story still: ${path}`);
    return readFile(path);
  }
  if (!Array.isArray(savedIndex.scenes)) throw new Error("Story still index has an invalid scene list");
  if (renderer === "local") {
    if (!isDeepStrictEqual(savedIndex, index)) {
      throw new Error("Story still index does not match the storyboard. Regenerate story stills.");
    }
    const reference = illustrateCharacter(story.character);
    const referencePath = join(stillsDir, index.characterReference!);
    if (!(await lstat(referencePath)).isFile() || !(await readFile(referencePath)).equals(Buffer.from(reference))) {
      throw new Error("Story character reference does not match the storyboard. Regenerate story stills.");
    }
    const verifiedEntries = await Promise.all(entries.map(async (entry) => {
      const expected = Buffer.from(illustrateScene(reference, entry.scene, entry.phase));
      const still = await readStill(entry.file);
      if (!still.equals(expected)) {
        throw new Error(`Story still does not match the storyboard: ${entry.file}. Regenerate story stills.`);
      }
      return { ...entry, still };
    }));
    return { entries: verifiedEntries, index };
  }

  const savedScenes = savedIndex.scenes;
  const savedMetadata = {
    storyboardVersion: savedIndex.storyboardVersion,
    recordingId: savedIndex.recordingId,
    renderer: savedIndex.renderer,
    characterReference: savedIndex.characterReference,
  };
  const expectedMetadata = {
    storyboardVersion: index.storyboardVersion,
    recordingId: index.recordingId,
    renderer: index.renderer,
    characterReference: index.characterReference,
  };
  if (Object.keys(savedIndex).length !== 5 || savedScenes.length !== entries.length ||
    !isDeepStrictEqual(savedMetadata, expectedMetadata)) {
    throw new Error("Firefly still index does not match the storyboard. Regenerate story stills.");
  }
  const verifiedEntries = await Promise.all(entries.map(async (entry, i) => {
    const savedScene = savedScenes[i];
    if (!isRecord(savedScene) || Object.keys(savedScene).length !== 4 ||
      savedScene.phase !== entry.phase || savedScene.sceneId !== entry.scene.id ||
      typeof savedScene.file !== "string" ||
      !new RegExp(`^${entry.stem}\\.(jpg|png|webp)$`).test(savedScene.file) ||
      typeof savedScene.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(savedScene.sha256)) {
      throw new Error(`Firefly still index is missing a valid image hash for ${entry.file}`);
    }
    const still = await readStill(savedScene.file);
    if (sha256(still) !== savedScene.sha256) {
      throw new Error(`Firefly still does not match its saved hash: ${savedScene.file}. Regenerate story stills.`);
    }
    return { ...entry, file: savedScene.file, still };
  }));
  return { entries: verifiedEntries, index };
}
