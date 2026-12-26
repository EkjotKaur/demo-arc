import { basename, join, resolve } from "node:path";
import { readJson } from "./prepare-input.ts";
import { readSavedStory } from "./validate-story.ts";

export async function loadSavedStory(recording: string) {
  if (!recording.trim()) throw new Error("Expected a recording folder path");
  const folder = resolve(recording);
  const path = join(folder, "story", "story.json");
  const value = await readJson(path, "saved story");
  try {
    return readSavedStory(value, basename(folder));
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new Error(`Cannot use saved story ${path}: ${error.message}`, { cause: error });
  }
}
